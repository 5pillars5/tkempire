"""Actual cross-UID signed archive publication and authenticated reader in disposable CI."""
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import pwd
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import time

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ed25519
from private_spool import AtomicSpool,canonical,strict_json
from phase6_fixtures import make_receipts
from phase6_archive import GroupArchive,ArchiveProjection
from signed_archive import sign_snapshot,anchor_from
from dataclasses import asdict

EPOCH="synthetic-phase6-uid-epoch-12345"

def getarchive(root):
    cfg=json.loads((root/"config.json").read_bytes())
    public=ed25519.Ed25519PublicKey.from_public_bytes((root/"public").read_bytes())
    return GroupArchive(evidence=root/"evidence",authority=root/"anchor",
                 forbidden_roots=[root/"repo",root/"web"],public=public,epoch=EPOCH,**cfg)

def child(root,op,stamp):
    a=getarchive(root)
    now=dt.datetime.fromtimestamp(stamp,dt.timezone.utc)
    if op in ("stage","stage-outage"):
        previous=None
        # Writer receives previous independently from authority, not write access.
        p=root/"previous.json"
        if p.exists():previous=anchor_from(json.loads(p.read_bytes()))
        key=ed25519.Ed25519PrivateKey.from_private_bytes((root/"secret"/"key").read_bytes())
        from phase6_run import sign_run
        from phase6_fixtures import FAILURES
        prior_raw=None if previous is None else (root/"evidence"/("bundle-"+previous.bundle_sha256+".json")).read_bytes()
        raw=sign_run(key,epoch=EPOCH,previous=previous,previous_raw=prior_raw,now=now,
                     failures=tuple(sorted(FAILURES)) if op=="stage-outage" else ())
        candidate=a.stage(raw,previous=previous)
        print(canonical(asdict(candidate)).decode())
    elif op=="read":
        data=ArchiveProjection(a,lambda:stamp,max_age=60).read()
        # Exercise the actual protected request path in reader process.
        import jwt
        from cryptography.hazmat.primitives.asymmetric import rsa
        from test_access_jwt import jwk,ISS,AUD,OWNER,EMAIL,POLICY
        from access_jwt import AccessJWTVerifier,KeyCache
        from cloudflare_adapter import OwnerAdapter,PolicyEvidence
        from ingress import IngressBoundVault
        from replay import DurableReplay
        from phase6_service import FixtureService,DOMAIN,request_digest
        clock=int(time.time())
        key=rsa.generate_private_key(public_exponent=65537,key_size=2048)
        proofkey=ed25519.Ed25519PrivateKey.generate()
        adapter=OwnerAdapter(issuer=ISS,audience=AUD,owner_subject=OWNER,owner_email=EMAIL,policy_digest=POLICY,gateway_issuer="fixture-gateway")
        verifier=AccessJWTVerifier(adapter=adapter,keys=KeyCache(ISS,lambda _:canonical({"keys":[jwk(key,"fixture")]})),clock=lambda:clock)
        vault=IngressBoundVault(host="vault.example.test",issuer="fixture-gateway",owner_subject=OWNER,key=secrets.token_bytes(32),
                   store=ArchiveProjection(a,lambda:stamp,max_age=60),clock=lambda:clock,
                   replay=DurableReplay(root/"replay",[root/"repo",root/"web"]))
        svc=FixtureService(vault,verifier,proofkey.public_key())
        token=jwt.encode({"iss":ISS,"aud":[AUD],"sub":OWNER,"email":EMAIL,"iat":clock-1,"nbf":clock-1,"exp":clock+120,"type":"app",
                          "identity_nonce":secrets.token_hex(16)},key,algorithm="RS256",headers={"kid":"fixture","typ":"JWT"})
        def req(method,path,cookie=None):
            h=[["Host","vault.example.test"],["Cf-Access-Jwt-Assertion",token]]
            if method=="POST":h.append(["Origin","https://vault.example.test"])
            if cookie:h.append(["Cookie",cookie])
            policy=PolicyEvidence(AUD,OWNER,EMAIL,POLICY,hashlib.sha256(token.encode()).hexdigest(),clock-1,clock+30,True,True,True,True)
            proof=canonical({"mode":"SYNTHETIC_ONLY","request_sha256":request_digest(method,path,h,b""),"nonce":secrets.token_urlsafe(24),"policy":asdict(policy)})
            return svc.request(method,path,h,proof=proof,signature=proofkey.sign(DOMAIN+proof))
        denied=svc.request("GET","/api/intelligence",[])
        assert denied["status"]=="403 Forbidden"
        login=req("POST","/session/exchange")
        assert login["status"]=="303 See Other",login
        result=req("GET","/api/intelligence",login["headers"]["Set-Cookie"].split(";")[0])
        assert result["status"]=="200 OK",result
        assert json.loads(result["body"])==data
        assert "no-store" in result["headers"]["Cache-Control"]
        assert all(s not in result["body"] for s in (b"Example Biotech",b"fixture_origin",b"payload_sha256",b"0000001234",b"signature"))
        print("AUTHENTICATED_READER_PASS")
    elif op=="commit":
        previous=anchor_from(json.loads((root/"previous.json").read_bytes()))
        candidate=anchor_from(json.loads((root/"candidate.json").read_bytes()))
        a.commit(candidate,previous=previous)
    elif op=="crash":
        previous=anchor_from(json.loads((root/"previous.json").read_bytes()))
        candidate=anchor_from(json.loads((root/"candidate.json").read_bytes()))
        a.commit(candidate,previous=previous,before_pointer=lambda:os.kill(os.getpid(),signal.SIGKILL))
    elif op=="crash-after":
        previous=anchor_from(json.loads((root/"previous.json").read_bytes()))
        candidate=anchor_from(json.loads((root/"candidate.json").read_bytes()))
        a.commit(candidate,previous=previous,after_pointer=lambda:os.kill(os.getpid(),signal.SIGKILL))
    else:raise ValueError("unexpected op")

def main():
    if os.geteuid()!=0:raise SystemExit("root ephemeral CI only")
    writer,reader,outsider=[pwd.getpwnam(x) for x in ("nobody","daemon","www-data")]
    assert len({x.pw_uid for x in (writer,reader,outsider)})==3
    with tempfile.TemporaryDirectory(prefix="vault-phase6-uid-") as tmp:
        root=Path(tmp);root.chmod(0o711)
        def directory(name,uid,gid,mode):
            d=root/name;d.mkdir();os.chown(d,uid,gid);d.chmod(mode);return d
        directory("repo",0,0,0o755);directory("web",0,0,0o755)
        directory("evidence",writer.pw_uid,reader.pw_gid,0o2750)
        directory("anchor",0,reader.pw_gid,0o750)
        directory("spool",writer.pw_uid,writer.pw_gid,0o700)
        directory("secret",writer.pw_uid,writer.pw_gid,0o700)
        directory("replay",reader.pw_uid,reader.pw_gid,0o700)
        # Copy only exact checked fixture and Vault source into root-controlled
        # scratch to avoid CI workspace ancestor permissions. No credentials.
        code=root/"code";shutil.copytree(Path(__file__).resolve().parent,code,ignore=shutil.ignore_patterns("__pycache__"))
        fixtures=root/"fixtures";fixtures.mkdir()
        for name in ("collector.py","test_collector.py"):
            shutil.copyfile(Path(os.environ["FDA_FIXTURE_ROOT"])/name,fixtures/name)
        for d in (code,fixtures):
            d.chmod(0o755)
            for p in d.rglob("*"):p.chmod(0o755 if p.is_dir() else 0o644)
        # Copy venv to scratch; invoke its actual interpreter, keeping the
        # hash-verified site-packages, without modifying system Python.
        envpath=root/"venv"
        shutil.copytree(Path(sys.prefix),envpath,symlinks=True)
        envpath.chmod(0o755)
        for p in envpath.rglob("*"):
            if not p.is_symlink():p.chmod(0o755 if p.is_dir() or os.access(p,os.X_OK) else 0o644)
        interpreter=envpath/"bin"/"python"
        env={"PATH":"/usr/bin:/bin","LANG":"C.UTF-8","FDA_FIXTURE_ROOT":str(fixtures)}
        cfg={"writer_uid":writer.pw_uid,"reader_gid":reader.pw_gid,"authority_uid":0}
        (root/"config.json").write_bytes(canonical(cfg));(root/"config.json").chmod(0o644)
        key=ed25519.Ed25519PrivateKey.generate()
        (root/"public").write_bytes(key.public_key().public_bytes(serialization.Encoding.Raw,serialization.PublicFormat.Raw))
        (root/"public").chmod(0o644)
        p=root/"secret"/"key";p.write_bytes(key.private_bytes(serialization.Encoding.Raw,serialization.PrivateFormat.Raw,serialization.NoEncryption()));os.chown(p,writer.pw_uid,writer.pw_gid);p.chmod(0o600)
        def run(op,stamp,who=None,expected=0):
            uid=0 if who is None else who.pw_uid;gid=0 if who is None else who.pw_gid
            result=subprocess.run([str(interpreter),"-B",str(code/"phase6_uid_probe.py"),str(root),op,str(stamp)],env=env,
                       user=uid,group=gid,extra_groups=[],capture_output=True,timeout=30)
            if result.returncode!=expected:raise AssertionError((op,expected,result.returncode,result.stderr.decode()[-3000:]))
            return result.stdout
        t=int(time.time())
        candidate=anchor_from(strict_json(run("stage",t,writer)))
        # The root-controlled authority commits the writer's already durable
        # staged bytes, not an assertion about a hash supplied by the writer.
        os.environ["FDA_FIXTURE_ROOT"]=str(fixtures)
        a=getarchive(root);a.commit(candidate,previous=None,bootstrap=True)
        assert b"AUTHENTICATED_READER_PASS" in run("read",t,reader)
        (root/"previous.json").write_bytes(canonical(asdict(candidate)));(root/"previous.json").chmod(0o644)
        second=anchor_from(strict_json(run("stage",t+1,writer)))
        (root/"candidate.json").write_bytes(canonical(asdict(second)));(root/"candidate.json").chmod(0o644)
        run("crash",t+1,expected=-signal.SIGKILL)
        assert a.current()[0]==candidate
        assert b"AUTHENTICATED_READER_PASS" in run("read",t+1,reader)
        run("crash-after",t+1,expected=-signal.SIGKILL)
        assert a.current()[0]==second
        assert b"AUTHENTICATED_READER_PASS" in run("read",t+1,reader)
        # A staged old valid bundle exists, but only the authority anchor selects current.
        assert a.current()[0].sequence==2
        # Repeat actual process kills with a full outage journal.
        old=a.current()[1]
        (root/"previous.json").write_bytes(canonical(asdict(second)))
        third=anchor_from(strict_json(run("stage-outage",t+2,writer)))
        (root/"candidate.json").write_bytes(canonical(asdict(third)))
        run("crash",t+2,expected=-signal.SIGKILL)
        assert a.current()[0]==second
        assert b"AUTHENTICATED_READER_PASS" in run("read",t+2,reader)
        run("crash-after",t+2,expected=-signal.SIGKILL)
        actual,new=a.current()
        assert actual==third
        assert new["run_journal"]["report"]["receipts"]==[]
        for source,entry in new["sources"].items():
            assert entry["status"]=="ERROR" and entry["retained"]
            assert all(entry[k]==old["sources"][source][k] for k in ("observed_at","receipt_sha256","rows"))
        assert b"AUTHENTICATED_READER_PASS" in run("read",t+2,reader)
        print("PHASE6_FULL_OUTAGE_REAL_AUTHORITY_KILL_AND_RETENTION_PASS")
        for who,op,expected in ((writer,"commit",1),(reader,"commit",1),(outsider,"read",1)):
            run(op,t+1,who,expected)
        assert not list((root/"web").iterdir()) and not list((root/"repo").iterdir())
        print("PHASE6_DISTINCT_UID_AUTHENTICATED_HANDOFF_PASS writer="+str(writer.pw_uid)+" reader="+str(reader.pw_uid)+" authority=0 outsider="+str(outsider.pw_uid))
        print("PHASE6_REAL_AUTHORITY_KILL_BEFORE_AFTER_POINTER_PASS")
if __name__=="__main__":
    if len(sys.argv)==1:main()
    else:child(Path(sys.argv[1]),sys.argv[2],int(sys.argv[3]))
