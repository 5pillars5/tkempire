"""Measured offline fixture benchmark, not production load or SLA qualification."""
import json
import os
from pathlib import Path
import resource
import subprocess
import sys
import time
import sqlite3
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey,Ed25519PublicKey
import test_phase7_retention as fx
from phase7_capacity import measure_tree,measured_growth,StoragePolicy,MIB
from phase7_encrypted_export import PublicAudit,export_history,restore_history
from private_spool import canonical,digest
from phase7_witness import Trust

def rss():return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss*1024
def stamp():return time.perf_counter()
def emit(label,value):print(label+" "+json.dumps(value,sort_keys=True),flush=True)
def audit_for(f,role):
    if role=="auth":
        return PublicAudit(role=role,scope=fx.SCOPE,hot_rows=f.auth_hot,owner=f.owner.public_key(),auth_public=f.authkey.public_key())
    return PublicAudit(role=role,scope=digest(canonical([role,fx.VAULT,fx.EPOCH])),hot_rows=f.intel_hot,
                       trust=f.trust,writer=f.writer.public_key(),floor_public=f.fkey.public_key())
def fresh_restart(f,role,path,audit,expected):
    # New interpreter with only pinned public keys; no authority signing keys.
    params={"role":role,"path":str(path),"scope":audit.scope,"hot_rows":audit.hot_rows,
            "owner":f.owner.public_key().public_bytes_raw().hex(),"auth":f.authkey.public_key().public_bytes_raw().hex(),
            "witness":f.wkey.public_key().public_bytes_raw().hex(),"writer":f.writer.public_key().public_bytes_raw().hex(),
            "floor":f.fkey.public_key().public_bytes_raw().hex()}
    t=stamp()
    r=subprocess.run([sys.executable,"-B",__file__,"--audit-child",json.dumps(params)],capture_output=True,text=True,timeout=180,check=True)
    value=json.loads(r.stdout);value["process_wall_s"]=stamp()-t
    assert value["report"]==expected
    return value
def child(params):
    def pub(k):return Ed25519PublicKey.from_public_bytes(bytes.fromhex(params[k]))
    trust=Trust(fx.VAULT,fx.EPOCH,pub("owner"),pub("witness"))
    a=PublicAudit(role=params["role"],scope=params["scope"],hot_rows=params["hot_rows"],owner=pub("owner"),
                  auth_public=pub("auth"),trust=trust,writer=pub("writer"),floor_public=pub("floor"))
    t=stamp();cpu=time.process_time()
    with sqlite3.connect(Path(params["path"]).as_uri()+"?mode=ro",uri=True) as db:
        db.execute("BEGIN");r=a.audit(db)
    print(json.dumps({"report":r,"audit_wall_s":stamp()-t,"audit_cpu_s":time.process_time()-cpu,"peak_rss_bytes":rss()}))
def run():
    f=fx.RetentionTests("test_authentication_capacity_beyond_4096");f.setUp()
    try:
        f.start_auth();f.start_intel()
        samples={k:[] for k in ("auth","witness","floor")}
        paths={"auth":f.auth.root,"witness":f.w.history.root,"floor":f.f.history.root}
        authorities={"auth":f.auth,"witness":f.w.history,"floor":f.f.history}
        start=stamp();cpu=time.process_time()
        def sample(role,n):
            m=measure_tree(paths[role])
            samples[role].append({"sequence":n,"logical_bytes":m["logical_bytes"],"allocated_bytes":m["allocated_bytes"],"elapsed_s":stamp()-start})
        for role in samples:sample(role,1)
        # Authentication churn includes real issued/consumed handles.
        for n in range(2,8193):
            if n%2==0:
                h=digest(("handle-"+str(n)).encode())
                f.auth_step(pending=[{"handle":h,"token":digest(b"fixture-token"),"intent":digest(b"fixture-intent"),
                                      "challenge":digest(("challenge-"+str(n)).encode()),"expires":f.now+30,"revision":1}])
            else:f.auth_step(pending=[],counter=n//2)
            if n in (1024,4096,8192):sample("auth",n)
        for n in range(2,513):
            f.intel_step()
            if n in (64,256,512):
                sample("witness",n);sample("floor",n)
        emit("VAULT_CAPACITY_WRITE",{"wall_s":stamp()-start,"cpu_s":time.process_time()-cpu,"peak_rss_bytes":rss()})
        policy=StoragePolicy(reserve_bytes=MIB,warning_bytes=2*MIB,maximum_archive_bytes=512*MIB,maximum_parts=10000)
        signer=Ed25519PrivateKey.generate();key=os.urandom(32)
        forbidden=list(paths.values())+[f.root/"repo",f.root/"web",f.root/"credential"]
        for role in samples:
            a=audit_for(f,role);authority=authorities[role]
            report=f.auth.audit() if role=="auth" else (f.w.audit() if role=="witness" else f.f.audit())
            assert report["sequence"]==(8192 if role=="auth" else 512)
            path=authority.path
            restart=fresh_restart(f,role,path,a,report)
            d=f.root/("export-"+role);d.mkdir(mode=0o700)
            out=f.root/("restore-"+role);out.mkdir(mode=0o700)
            t=stamp();cpu=time.process_time()
            with authority.connection() as db:
                db.execute("BEGIN")
                pin=export_history(db,a,directory=d,forbidden=forbidden,key=key,export_signer=signer,
                                   expected_sequence=report["sequence"],expected_tip=report["tip_sha256"],policy=policy)
            export_s=stamp()-t;export_cpu=time.process_time()-cpu
            t=stamp();cpu=time.process_time()
            restored=restore_history(a,directory=d,destination=out,forbidden=forbidden,key=key,export_public=signer.public_key(),
                                     expected_catalog=pin["catalog_sha256"],expected_sequence=pin["sequence"],expected_tip=pin["tip_sha256"],policy=policy)
            assert restored==report
            emit("VAULT_CAPACITY_ROLE",{"role":role,"samples":samples[role],"growth":measured_growth(samples[role]),
                "restart":restart,"export_wall_s":export_s,"export_cpu_s":export_cpu,"export_bytes":measure_tree(d)["logical_bytes"],
                "restore_wall_s":stamp()-t,"restore_cpu_s":time.process_time()-cpu,"restored_bytes":measure_tree(out)["logical_bytes"],
                "peak_process_rss_bytes":rss(),"sequence":report["sequence"],"segments":report["segments"]})
        print("VAULT_SYNTHETIC_CAPACITY_BENCHMARK_PASS",flush=True)
    finally:f.doCleanups()
if __name__=="__main__":
    if len(sys.argv)==3 and sys.argv[1]=="--audit-child":child(json.loads(sys.argv[2]))
    elif len(sys.argv)==1:run()
    else:raise SystemExit("invalid benchmark arguments")
