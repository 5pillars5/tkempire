import os
import subprocess
import sys
from pathlib import Path
import tempfile
import unittest
from replay import DurableReplay
from ingress import IngressBoundVault, VerifiedIngress
from vault import Vault, PrivateStore, AUDIENCE
from test_vault import VaultTests, HOST, ISS, OWNER, KEY, signed

# Import the fixture class as a module attribute instead of exposing it to
# unittest discovery, so original 35 tests are counted exactly once.
import test_vault
del VaultTests

class DurableBoundaryTests(unittest.TestCase):
    def setUp(self):
        self.fixture=test_vault.VaultTests()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        f=self.fixture
        self.directory=Path(f.temp.name)/"replay"
        self.directory.mkdir(mode=0o700)
        self.guard=DurableReplay(self.directory,[f.web,f.repo])
        self.peer=VerifiedIngress(ISS,OWNER,AUDIENCE,f.clock.now+300,True)
        self.args=dict(host=HOST,issuer=ISS,owner_subject=OWNER,key=KEY,store=f.store,clock=f.clock)
        f.v=IngressBoundVault(replay=self.guard,**self.args)
    def login(self,peer=None,**kw):
        f=self.fixture
        return f.login(**{"vault.verified_ingress":self.peer if peer is None else peer},**kw)
    def auth(self):
        r=self.login()
        self.assertEqual(r["status"],"303 See Other")
        return r["headers"]["Set-Cookie"].split(";")[0]
    def request(self,cookie,peer=None,**kw):
        return self.fixture.request(cookie=cookie,**{"vault.verified_ingress":self.peer if peer is None else peer},**kw)
    def test_durable_marker_after_restart(self):
        c=self.auth()
        f=self.fixture
        guard=DurableReplay(self.directory,[f.web,f.repo])
        f.v=IngressBoundVault(replay=guard,**self.args)
        self.assertEqual(self.login()["status"],"401 Unauthorized")
        self.assertEqual(self.request(c)["status"],"401 Unauthorized")
        self.assertEqual(len(list(self.directory.iterdir())),1)
    def test_real_child_process_replay(self):
        f=self.fixture
        code="import json,sys;from replay import DurableReplay;g=DurableReplay(sys.argv[1],sys.argv[2:4]);g.consume(json.loads(sys.argv[4]))"
        args=[sys.executable,"-B","-c",code,str(self.directory),str(f.web),str(f.repo)]
        import json
        args.append(json.dumps(f.claims()))
        env=dict(os.environ,PYTHONPATH=str(Path(__file__).resolve().parent))
        # Actual process consumes and exits without creating a session.
        first=subprocess.run(args,env=env,capture_output=True,timeout=5)
        self.assertEqual(first.returncode,0,first.stderr.decode())
        second=subprocess.run(args,env=env,capture_output=True,timeout=5)
        self.assertNotEqual(second.returncode,0)
        self.assertEqual(self.login()["status"],"401 Unauthorized")
    def test_two_child_processes_one_consumption(self):
        f=self.fixture
        import json
        code="import json,sys;from replay import DurableReplay;DurableReplay(sys.argv[1],sys.argv[2:4]).consume(json.loads(sys.argv[4]))"
        args=[sys.executable,"-B","-c",code,str(self.directory),str(f.web),str(f.repo),json.dumps(f.claims())]
        env=dict(os.environ,PYTHONPATH=str(Path(__file__).resolve().parent))
        a=subprocess.Popen(args,env=env,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
        b=subprocess.Popen(args,env=env,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
        a.communicate(timeout=5);b.communicate(timeout=5)
        self.assertEqual(sum(x.returncode==0 for x in (a,b)),1)
        self.assertEqual(len(list(self.directory.iterdir())),1)
    def test_marker_mode_and_no_raw_identity(self):
        self.auth()
        marker=next(self.directory.iterdir())
        self.assertEqual(marker.stat().st_mode&0o777,0o600)
        self.assertEqual(marker.read_bytes(),b"")
        self.assertNotIn(OWNER,marker.name)
    def test_capacity_fails_closed(self):
        f=self.fixture
        f.v=IngressBoundVault(replay=DurableReplay(self.directory,[f.web,f.repo],capacity=1),**self.args)
        self.auth()
        self.assertEqual(self.login(claims=f.claims(jti="B"*32))["status"],"401 Unauthorized")
    def test_replay_store_missing(self):
        self.directory.rmdir()
        self.assertEqual(self.login()["status"],"401 Unauthorized")
    def test_replay_directory_replaced(self):
        self.directory.rename(self.directory.with_name("old-replay"))
        self.directory.mkdir(mode=0o700)
        self.assertEqual(self.login()["status"],"401 Unauthorized")
    def test_replay_bad_mode(self):
        self.directory.chmod(0o755)
        self.assertEqual(self.login()["status"],"401 Unauthorized")
    def test_replay_no_public_overlap(self):
        f=self.fixture
        with self.assertRaises(ValueError):
            DurableReplay(f.web,[f.web,f.repo])
    def test_no_direct_origin_even_valid_cookie(self):
        c=self.auth()
        self.assertEqual(self.fixture.request(cookie=c)["status"],"403 Forbidden")
        self.assertEqual(self.fixture.request(cookie=c,HTTP_X_VAULT_VERIFIED_INGRESS="true")["status"],"403 Forbidden")
    def test_no_direct_exchange_even_valid_assertion(self):
        self.assertEqual(self.fixture.login()["status"],"403 Forbidden")
    def test_wrong_ingress_subject(self):
        c=self.auth()
        self.assertEqual(self.request(c,VerifiedIngress(ISS,"other",AUDIENCE,10300,True))["status"],"403 Forbidden")
    def test_wrong_ingress_issuer_or_audience(self):
        c=self.auth()
        for peer in (VerifiedIngress("other",OWNER,AUDIENCE,10300,True),
                     VerifiedIngress(ISS,OWNER,"other",10300,True)):
            self.assertEqual(self.request(c,peer)["status"],"403 Forbidden")
    def test_expired_ingress_or_mfa_missing(self):
        c=self.auth()
        for peer in (VerifiedIngress(ISS,OWNER,AUDIENCE,10000,True),
                     VerifiedIngress(ISS,OWNER,AUDIENCE,10300,False)):
            self.assertEqual(self.request(c,peer)["status"],"403 Forbidden")
    def test_ingress_rejection_no_cache(self):
        r=self.fixture.request()
        self.assertIn("no-store",r["headers"]["Cache-Control"])
    def test_clock_rollback_revokes_session(self):
        c=self.auth()
        self.fixture.clock.now-=1
        self.assertEqual(self.request(c)["status"],"401 Unauthorized")
        self.fixture.clock.now+=1
        self.assertEqual(self.request(c)["status"],"401 Unauthorized")
    def test_snapshot_directory_replacement(self):
        c=self.auth()
        f=self.fixture
        f.private.rename(f.private.with_name("old-private"))
        f.private.mkdir(mode=0o700)
        f.write()
        self.assertEqual(self.request(c)["status"],"503 Service Unavailable")
    def test_symlink_ancestor_denied(self):
        f=self.fixture
        link=Path(f.temp.name)/"alias"
        link.symlink_to(Path(f.temp.name),target_is_directory=True)
        with self.assertRaises(ValueError):
            PrivateStore(link/"private",[f.web,f.repo])
    def test_explicit_storage_boundaries_required(self):
        with self.assertRaises(ValueError):
            PrivateStore(self.fixture.private,[])
