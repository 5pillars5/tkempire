"""Signed synthetic activation and manifest policy regression fixtures."""
from pathlib import Path
import tempfile
import unittest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from private_spool import canonical,digest
from phase7_witness import signed
from phase9_deployment import GRANT,GrantLedger,make_grant,verify_grant,render_unit,require_namespace,role_profiles,release_digest
class DeploymentTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name);(self.root/"own").mkdir();(self.root/"other").mkdir()
        self.key=Ed25519PrivateKey.generate();self.now=1797260400
        self.c={"version":1,"mode":"SYNTHETIC_ONLY","role":"auth_authority","host":"fixture-nyc2",
            "epoch":"synthetic-deployment-fixture-v1","release_sha256":release_digest(),"namespace":1234,"host_namespace":1233,
            "local":"192.0.2.2","peer":"192.0.2.1","port":18443,"root":str(self.root),"uid":65534,"gid":65534}
    def grant(self,action="render",challenge="a"*64):
        return make_grant(self.c,self.key,now=self.now,expires=self.now+30,challenge=challenge,action=action)
    def test_activation_grant_exact_binding_and_wrong_owner(self):
        raw=self.grant();verify_grant(raw,self.c,self.key.public_key(),self.now,"render")
        for k,v in (("release_sha256","f"*64),("namespace",1235),("port",18444),("uid",1),("epoch","other-synthetic-deployment-v1")):
            with self.assertRaises(ValueError):verify_grant(raw,dict(self.c,**{k:v}),self.key.public_key(),self.now,"render")
        with self.assertRaises(ValueError):verify_grant(raw,self.c,Ed25519PrivateKey.generate().public_key(),self.now,"render")
        with self.assertRaises(ValueError):verify_grant(raw,self.c,self.key.public_key(),self.now,"namespace_rpc")
    def test_activation_grant_expiry_future_and_tampering(self):
        raw=self.grant()
        for t in (self.now-1,self.now+30):
            with self.assertRaises(ValueError):verify_grant(raw,self.c,self.key.public_key(),t,"render")
        with self.assertRaises(ValueError):verify_grant(raw[:-1]+b" ",self.c,self.key.public_key(),self.now,"render")
        raw=make_grant(self.c,self.key,now=self.now,expires=self.now+61,challenge="b"*64,action="render")
        with self.assertRaises(ValueError):verify_grant(raw,self.c,self.key.public_key(),self.now,"render")
    def test_activation_grant_replay_persists_across_reopen(self):
        path=self.root/"grants.sqlite";args=dict(owner=self.key.public_key(),scope=digest(canonical(self.c)))
        ledger=GrantLedger(path,create=True,**args);raw=self.grant()
        ledger.consume(raw,self.c,self.key.public_key(),self.now,"render")
        ledger=GrantLedger(path,**args)
        with self.assertRaisesRegex(ValueError,"replay"):ledger.consume(raw,self.c,self.key.public_key(),self.now,"render")
        ledger.consume(self.grant(challenge="b"*64),self.c,self.key.public_key(),self.now+1,"render")
        with self.assertRaisesRegex(ValueError,"clock"):ledger.consume(self.grant(challenge="c"*64),self.c,self.key.public_key(),self.now,"render")
    def test_inactive_hardened_manifest_exact_limits_and_paths(self):
        s=render_unit(self.c,self.grant(),self.key.public_key(),self.now)
        for item in ("ExecStart=/bin/false","IPAddressDeny=any","IPAddressAllow=192.0.2.1/32","NoNewPrivileges=yes","ProtectSystem=strict","CPUQuota=20%","MemoryMax=128M","TasksMax=16","ReadOnlyPaths="+str(self.root),"ReadWritePaths="+str(self.root/"own"),"InaccessiblePaths="+str(self.root/"other")):
            self.assertIn(item,s)
        self.assertNotIn("[Install]",s);self.assertNotIn("@",s)
        self.assertEqual(role_profiles()["vault_reader"]["memory_max_mib"],128)
    def test_renderer_rejects_injected_paths_public_addresses_and_root_user(self):
        for k,v in (("root",str(self.root)+"\nExecStart=/bin/sh"),("peer","8.8.8.8"),("local","0.0.0.0"),("uid",0),("mode","PRODUCTION"),("host","actual-host")):
            with self.assertRaises(ValueError):make_grant(dict(self.c,**{k:v}),self.key,now=self.now,expires=self.now+30,challenge="a"*64,action="render")
    def test_host_namespace_is_not_approved_by_signature_alone(self):
        import os
        c=dict(self.c,namespace=os.stat("/proc/self/ns/net").st_ino,host_namespace=os.stat("/proc/self/ns/net").st_ino)
        raw=make_grant(c,self.key,now=self.now,expires=self.now+30,challenge="a"*64,action="namespace_rpc")
        verify_grant(raw,c,self.key.public_key(),self.now,"namespace_rpc")
        with self.assertRaises(ValueError):require_namespace(c)
