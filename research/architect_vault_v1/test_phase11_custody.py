"""Additive public-only Phase 11 regression; prior tests stay untouched."""
import unittest
from cryptography.hazmat.primitives.asymmetric import ed25519,rsa
from phase10_recovery import Store,grant,MODE
from phase11_custody import (IndependentAnchor,PublicReplay,prove_pin,propose,
                             sync_replica,PIN_PROOF)
from phase7_witness import signed
from private_spool import ZERO,digest
from test_phase7_webauthn import INTENT


class CustodyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):cls.rsa=rsa.generate_private_key(public_exponent=65537,key_size=2048)

    def setUp(self):
        # Import locally so unittest cannot collect another copy of the old class.
        from test_phase10_recovery import RecoveryTests
        f=RecoveryTests();f.rsa=self.rsa;f.setUp();self.addCleanup(f.doCleanups);self.f=f
        self.pin_key=ed25519.Ed25519PrivateKey.generate()
        self.public={"authority":f.authority.public_key(),"admin":f.admin.public_key(),
                     "recovery":f.recovery.public_key(),"anchor":f.anchor_key.public_key(),
                     "pin":self.pin_key.public_key()}
        self.policy=PublicReplay(f.verifier,self.public)
        self.anchor=IndependentAnchor(Store(f.paths["scratch"],self.policy.scope,True),
                                      self.policy,f.anchor_key)
        self.proof=self.make_proof(0,ZERO)

    def make_proof(self,n,pin):
        return prove_pin(self.policy,{"version":1,"mode":MODE,"scope":self.policy.scope,
                                      "sequence":n,"pin":pin},self.pin_key)

    def grants(self,action,detail,*,prior=None):
        if prior is None:prior=self.policy.proof(self.proof)["pin"]
        return [grant(k,self.policy.scope,action,prior,detail,self.f.clock).hex()
                for k in (self.f.admin,self.f.recovery)]

    def append(self,e,headers=None):
        raw=propose(self.policy,self.proof,e,self.f.authority)
        ar=self.anchor.append(self.proof,raw,[] if headers is None else headers)
        self.proof=self.make_proof(self.policy.proof(self.proof)["sequence"]+1,digest(ar))
        return ar

    def bootstrap(self):
        detail={r:bytes(d[1]).hex() for r,d in (("primary",self.f.primary),("backup",self.f.backup))}
        self.append({"type":"BOOTSTRAP","grants":self.grants("BOOTSTRAP",detail)})

    def state(self):
        return self.policy.current(self.anchor.history(self.proof),self.proof)[0]

    def begin(self,role="backup"):
        token=self.f.verifier.verify(self.f.headers)
        event={"type":"BEGIN_AUTH","handle":"1"*64,"token":token.token_sha256,
               "intent":INTENT,"expires":self.f.clock+30,"role":role,"challenge":"2"*64}
        self.append(event,self.f.headers);return event

    def test_phase11_distinct_public_keys_required(self):
        with self.assertRaises(ValueError):PublicReplay(self.f.verifier,{**self.public,"pin":self.public["anchor"]})

    def test_phase11_forged_external_pin_rejected(self):
        record=self.policy.proof(self.proof)
        with self.assertRaises(ValueError):self.policy.proof(signed(PIN_PROOF,record,self.f.authority))
        with self.assertRaises(ValueError):self.policy.proof(signed(PIN_PROOF,{**record,"scope":"a"*64},self.pin_key))

    def test_phase11_dual_grant_independent_bootstrap(self):
        detail={"primary":bytes(self.f.primary[1]).hex(),"backup":bytes(self.f.backup[1]).hex()}
        grants=self.grants("BOOTSTRAP",detail)
        with self.assertRaises(ValueError):self.append({"type":"BOOTSTRAP","grants":[grants[0],grants[0]]})
        self.bootstrap();self.assertEqual(self.state()["revision"],1)

    def test_phase11_stale_pin_replay_rejected(self):
        old=self.proof;self.bootstrap()
        with self.assertRaises(ValueError):self.anchor.history(old)
        with self.assertRaises(ValueError):
            self.anchor.append(old,propose(self.policy,old,{"type":"DENY","handle":"a"*64},self.f.authority),[])

    def test_phase11_independent_jwt_binding(self):
        self.bootstrap();token=self.f.verifier.verify(self.f.headers)
        event={"type":"BEGIN_AUTH","handle":"1"*64,"token":token.token_sha256,
               "intent":INTENT,"expires":self.f.clock+30,"role":"primary","challenge":"2"*64}
        for headers in ([],self.f.token(sub="another-owner")):
            with self.assertRaises(ValueError):self.append(event,headers)
        with self.assertRaises(ValueError):self.append({**event,"token":"a"*64},self.f.headers)
        self.assertIsNone(self.state()["pending"])

    def test_phase11_authority_cannot_revoke_or_restore(self):
        self.bootstrap();p=self.policy.proof(self.proof)["pin"]
        fake=grant(self.f.authority,self.policy.scope,"REVOKE",p,{"role":"ALL"},self.f.clock).hex()
        with self.assertRaises(ValueError):self.append({"type":"REVOKE","role":"ALL","grants":[fake]})
        with self.assertRaises(ValueError):self.append({"type":"RECOVER","destination":"a"*64,"grants":[]})
        self.assertFalse(any(d["revoked"] for d in self.state()["devices"].values()))

    def test_phase11_independent_actual_assertion(self):
        self.bootstrap();e=self.begin();device=self.f.backup
        _,opts,_=self.policy.options(bytes(device[1]).hex(),e["challenge"])
        finish={"type":"AUTH","handle":e["handle"],"token":e["token"],"intent":INTENT,
                "response":self.f.response(opts,self.f.primary)}
        with self.assertRaises(ValueError):self.append(finish,self.f.headers)
        finish["response"]=self.f.response(opts,device)
        self.append(finish,self.f.headers)
        self.assertEqual(self.state()["devices"]["backup"]["counter"],1)
        with self.assertRaises(ValueError):self.append(finish,self.f.headers)

    def test_phase11_recovery_preserves_revocation_and_replica(self):
        self.bootstrap();g=self.grants("REVOKE",{"role":"ALL"})[0]
        self.append({"type":"REVOKE","role":"ALL","grants":[g]})
        path=self.f.paths["public"];destination=digest(str(path).encode())
        with self.assertRaises(ValueError):
            self.append({"type":"RECOVER","destination":destination,
                         "grants":self.grants("RECOVER",{"destination":"b"*64})})
        self.append({"type":"RECOVER","destination":destination,
                     "grants":self.grants("RECOVER",{"destination":destination})})
        rows=self.anchor.history(self.proof)
        replica=Store(path,self.policy.scope,True)
        result=sync_replica(replica,self.policy,rows,self.proof,recovery=True)
        self.assertTrue(all(d["revoked"] for d in result["state"]["devices"].values()))
        self.assertEqual(result["state"]["revision"],3)
        with self.assertRaises(ValueError):sync_replica(replica,self.policy,rows[:-1],self.proof)
