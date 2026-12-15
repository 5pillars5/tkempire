"""Actual Linux UID/key custody qualification in disposable hosted CI only.

Root is the trusted fixture owner/broker, not an untrusted service. Each of
five roles execs a separate interpreter with private mode-0600 key storage.
No sockets, persistent accounts, provider calls or real enrollment.
"""
import hashlib
import os
from pathlib import Path
import pwd
import secrets
import shutil
import stat
import subprocess
import sys
import tempfile
import time

import jwt
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec,ed25519,rsa
from fido2.cose import ES256
from fido2.webauthn import AttestedCredentialData

from access_jwt import AccessJWTVerifier,KeyCache
from cloudflare_adapter import OwnerAdapter
from phase10_recovery import Store,grant,require,keys,integer
from phase10_pin import DurableSyntheticPin
from phase11_custody import (ROLES,PublicReplay,IndependentAnchor,prove_pin,
                             propose,sync_replica)
from phase7_witness import public_bytes,verify
from private_spool import canonical,strict_json,digest,ZERO
from test_access_jwt import jwk,ISS,AUD,OWNER,EMAIL,POLICY
from test_phase7_webauthn import INTENT

ACCOUNTS=("nobody","daemon","www-data","backup","mail")
MAX_INPUT=2*1024*1024
OPS={"authority":{"propose","sync","recover","probe"},
     "admin":{"grant","probe"},"recovery":{"grant","probe"},
     "anchor":{"append","history","probe"},"pin":{"proof","ack","probe"}}


def trusted_json(path):
    st=path.lstat()
    require(stat.S_ISREG(st.st_mode) and st.st_uid==0 and st.st_nlink==1
            and stat.S_IMODE(st.st_mode)==0o644 and st.st_size<=MAX_INPUT,
            "trusted fixture config")
    return strict_json(path.read_bytes())


def write_config(path,data):
    # Root-owned immutable-to-service inputs, replaced only by root broker.
    temp=path.with_name(path.name+".new");temp.write_bytes(canonical(data))
    temp.chmod(0o644);os.replace(temp,path)


def identity(root,role):
    require(root.parent==Path("/run") and root.name.startswith("vault-phase11-")
            and root.resolve(strict=True)==root,"disposable root")
    st=root.lstat();require(st.st_uid==0 and stat.S_IMODE(st.st_mode)==0o711,"root custody")
    layout=trusted_json(root/"layout.json")
    require(role in ROLES and set(layout)==set(ROLES),"role layout")
    uid,gid=layout[role]
    require(os.getuid()==os.geteuid()==uid!=0 and os.getgid()==os.getegid()==gid
            and os.getgroups()==[],"actual service identity")
    d=root/role;st=d.lstat()
    require(stat.S_ISDIR(st.st_mode) and st.st_uid==uid and st.st_gid==gid
            and stat.S_IMODE(st.st_mode)==0o700,"private role root")
    return d,layout


def own_key(d):
    p=d/"key";st=p.lstat()
    require(stat.S_ISREG(st.st_mode) and st.st_uid==os.geteuid()
            and stat.S_IMODE(st.st_mode)==0o600 and st.st_nlink==1,"private key custody")
    return ed25519.Ed25519PrivateKey.from_private_bytes(p.read_bytes())


def policy_for(root):
    config=trusted_json(root/"trust.json")
    public={r:ed25519.Ed25519PublicKey.from_public_bytes(bytes.fromhex(v))
            for r,v in config["public"].items()}
    adapter=OwnerAdapter(issuer=ISS,audience=AUD,owner_subject=OWNER,owner_email=EMAIL,
                         policy_digest=POLICY,gateway_issuer="fixture-gateway")
    verifier=AccessJWTVerifier(adapter=adapter,
                keys=KeyCache(ISS,lambda _:canonical({"keys":[config["jwk"]]})),
                clock=lambda:int(time.time()))
    return PublicReplay(verifier,public)


def store(d,policy,name):
    path=d/name
    return Store(path,policy.scope,not (path/"phase10.sqlite").exists())


def rows_to_json(rows):return [[n,r.hex(),a.hex()] for n,r,a in rows]
def rows_from_json(rows):
    require(type(rows) is list and len(rows)<=128,"history bounds")
    return [(integer(n,1,128),bytes.fromhex(r),bytes.fromhex(a)) for n,r,a in rows]


def pin_holder(root,d,policy):
    return DurableSyntheticPin(d/"state",policy.scope,policy.public["anchor"],
        forbidden_roots=[root/r for r in ROLES if r!="pin"],
        create=not (d/"state"/"pin.lock").exists())


def cross_role_probe(root,d,role,layout):
    # Positive control and actual kernel EACCES on key and state objects.
    require(len((d/"key").read_bytes())==32,"own key readable")
    count=0
    targets=[root/r/"key" for r in ROLES if r!=role]+[root/"trust.json"]
    for target in targets:
        for flags in ((os.O_RDONLY,os.O_WRONLY) if target.name=="key" else (os.O_WRONLY,)):
            try:fd=os.open(target,flags|os.O_NOFOLLOW)
            except PermissionError:count+=1
            else:os.close(fd);raise AssertionError("cross-role key/config access allowed")
    for target in (root/"anchor"/"state"/"phase10.sqlite",root/"pin"/"state"/"pin.json"):
        if target.is_relative_to(d):continue
        for flags in (os.O_RDONLY,os.O_WRONLY):
            try:fd=os.open(target,flags|os.O_NOFOLLOW)
            except PermissionError:count+=1
            else:os.close(fd);raise AssertionError("cross-role state access allowed")
    try:os.setuid(0)
    except PermissionError:count+=1
    else:raise AssertionError("privilege escalation")
    return {"uid":os.geteuid(),"gid":os.getegid(),"pid":os.getpid(),"denials":count,
            "own_public":public_bytes(own_key(d).public_key()).hex()}


def child(root,role,op):
    d,layout=identity(root,role)
    if op=="keygen":
        key=ed25519.Ed25519PrivateKey.generate()
        fd=os.open(d/"key",os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600)
        with os.fdopen(fd,"wb") as f:
            f.write(key.private_bytes(serialization.Encoding.Raw,serialization.PrivateFormat.Raw,
                                     serialization.NoEncryption()))
            f.flush();os.fsync(f.fileno())
        return {"public":public_bytes(key.public_key()).hex(),"uid":os.geteuid(),"pid":os.getpid()}
    require(op in OPS[role],"cross-role operation denied")
    policy=policy_for(root);key=own_key(d)
    require(public_bytes(key.public_key())==public_bytes(policy.public[role]),"role key binding")
    raw=sys.stdin.buffer.read(MAX_INPUT+1);require(len(raw)<=MAX_INPUT,"bounded fixture request")
    q=strict_json(raw);require(type(q) is dict,"fixture request")
    if op=="probe":
        keys(q,"");return cross_role_probe(root,d,role,layout)
    if op=="grant":
        keys(q,"")
        a=trusted_json(root/"approval.json");keys(a,"action prior detail at")
        allowed=("BOOTSTRAP","REPLACE","RECOVER","REVOKE") if role=="admin" else ("BOOTSTRAP","REPLACE","RECOVER")
        require(a["action"] in allowed and 0<=policy.now()-integer(a["at"],0,2**53-1)<=20,
                "explicit fresh owner approval")
        return {"grant":grant(key,policy.scope,a["action"],a["prior"],a["detail"],a["at"]).hex()}
    if op=="propose":
        keys(q,"proof event")
        return {"receipt":propose(policy,bytes.fromhex(q["proof"]),q["event"],key).hex()}
    if op in ("append","history"):
        anchor=IndependentAnchor(store(d,policy,"state"),policy,key)
        if op=="append":
            keys(q,"proof receipt headers")
            return {"anchor":anchor.append(bytes.fromhex(q["proof"]),bytes.fromhex(q["receipt"]),q["headers"]).hex()}
        keys(q,"proof");return {"rows":rows_to_json(anchor.history(bytes.fromhex(q["proof"])))}
    if op in ("proof","ack"):
        holder=pin_holder(root,d,policy)
        if op=="ack":
            keys(q,"prior anchor");holder.acknowledge(q["prior"],bytes.fromhex(q["anchor"]))
        else:keys(q,"")
        record=holder.read()
        return {"proof":prove_pin(policy,record,key).hex(),"record":record}
    if op in ("sync","recover"):
        keys(q,"proof rows")
        rows=rows_from_json(q["rows"])
        # Validate before creating scratch. No arbitrary destination argument.
        policy.current(rows,bytes.fromhex(q["proof"]))
        return sync_replica(store(d,policy,"scratch" if op=="recover" else "state"),
                            policy,rows,bytes.fromhex(q["proof"]),recovery=op=="recover")
    raise ValueError("operation")


def main():
    require(os.geteuid()==0 and os.environ.get("VAULT_DISPOSABLE_CI")=="github-hosted"
            and os.environ.get("GITHUB_ACTIONS")=="true","disposable hosted root runner only")
    accounts=[pwd.getpwnam(x) for x in ACCOUNTS]
    require(len({a.pw_uid for a in accounts})==len({a.pw_gid for a in accounts})==5,"distinct OS roles")
    layout={r:[a.pw_uid,a.pw_gid] for r,a in zip(ROLES,accounts)}
    with tempfile.TemporaryDirectory(prefix="vault-phase11-",dir="/run") as temp:
        root=Path(temp);root.chmod(0o711);write_config(root/"layout.json",layout)
        for role,(uid,gid) in layout.items():
            for d in (root/role,root/role/"state",root/role/"scratch"):
                d.mkdir(mode=0o700);os.chown(d,uid,gid);d.chmod(0o700)
        source=Path(__file__).resolve().parent;code=root/"code"
        shutil.copytree(source,code,ignore=shutil.ignore_patterns("__pycache__"))
        for f in [code,*code.rglob("*")]:
            f.chmod(0o755 if f.is_dir() else 0o644)
        for name in ("phase11_uid_probe.py","phase11_custody.py","phase10_recovery.py","phase10_pin.py"):
            require(digest((source/name).read_bytes())==digest((code/name).read_bytes()),"scratch source binding")
        venv=root/"venv";shutil.copytree(Path(sys.prefix),venv,symlinks=True)
        for f in [venv,*venv.rglob("*")]:
            if not f.is_symlink():f.chmod(0o755 if f.is_dir() or os.access(f,os.X_OK) else 0o644)
        py=venv/"bin/python";script=code/Path(__file__).name
        env={"PATH":"/usr/bin:/bin","LANG":"C.UTF-8"}
        def run(role,op,q=None,*,as_role=None,deny=False):
            uid,gid=layout[as_role or role]
            result=subprocess.run([str(py),"-E","-s","-B",str(script),"child",str(root),role,op],
                input=canonical({} if q is None else q),env=env,user=uid,group=gid,extra_groups=[],
                capture_output=True,timeout=30)
            if deny:
                require(result.returncode==2 and result.stderr.startswith(b"DENIED:"),
                        "expected policy denial, not crash: "+str((role,op,result.returncode,result.stderr[-400:])))
                return None
            require(result.returncode==0,"child failure: "+str((role,op,result.returncode,result.stderr[-1200:])))
            return strict_json(result.stdout)
        generated={r:run(r,"keygen") for r in ROLES}
        require(len({v["uid"] for v in generated.values()})==5
                and len({v["public"] for v in generated.values()})==5,"independent keygen")
        gateway=rsa.generate_private_key(public_exponent=65537,key_size=2048)
        write_config(root/"trust.json",{"public":{r:v["public"] for r,v in generated.items()},
                                        "jwk":jwk(gateway,"fixture")})
        policy=policy_for(root)
        def token(**changes):
            now=int(time.time());c={"iss":ISS,"aud":[AUD],"sub":OWNER,"email":EMAIL,
                                    "iat":now-1,"nbf":now-1,"exp":now+180,"type":"app"}
            c.update(changes)
            return [["Cf-Access-Jwt-Assertion",jwt.encode(c,gateway,algorithm="RS256",
                     headers={"kid":"fixture","typ":"JWT"})]]
        def device(name):
            k=ec.generate_private_key(ec.SECP256R1())
            return k,AttestedCredentialData.create(bytes(16),name,ES256.from_cryptography_key(k.public_key()))
        primary,backup,new=device(b"primary"),device(b"backup"),device(b"replacement")
        # Only public trust material is passed to signers. Root holds synthetic
        # browser/gateway keys, not any of the five service signing keys.
        pin=run("pin","proof");proof=pin["proof"]
        def current():
            return run("anchor","history",{"proof":proof})["rows"]
        def grants(action,detail,dual=True):
            write_config(root/"approval.json",{"action":action,"prior":policy.proof(bytes.fromhex(proof))["pin"],
                                               "detail":detail,"at":int(time.time())})
            return [run(role,"grant")["grant"] for role in (("admin","recovery") if dual else ("admin",))]
        def candidate(event,old=None):
            return run("authority","propose",{"proof":old or proof,"event":event})["receipt"]
        def submit(event,headers=None,*,deny=False,old=None,ack=True):
            nonlocal proof
            prior=old or proof;receipt=candidate(event,prior)
            reply=run("anchor","append",{"proof":prior,"receipt":receipt,
                                        "headers":[] if headers is None else headers},deny=deny)
            if deny:return None
            if not ack:return reply["anchor"]
            new=run("pin","ack",{"prior":policy.proof(bytes.fromhex(prior))["pin"],"anchor":reply["anchor"]})
            proof=new["proof"];require(run("pin","proof")["proof"]==proof,"fresh pin process readback")
            return reply["anchor"]
        detail={"primary":bytes(primary[1]).hex(),"backup":bytes(backup[1]).hex()}
        dual=grants("BOOTSTRAP",detail)
        submit({"type":"BOOTSTRAP","grants":[dual[0],dual[0]]},deny=True)
        submit({"type":"BOOTSTRAP","grants":dual})
        run("authority","sync",{"proof":proof,"rows":current()})
        # Cross-role probes now target real initialized anchor and pin files.
        probes={r:run(r,"probe") for r in ROLES}
        require(len({v["uid"] for v in probes.values()})==5
                and all(v["denials"]>=10 and v["own_public"]==generated[r]["public"]
                        for r,v in probes.items()),"kernel custody evidence")
        for role,op in (("admin","grant"),("recovery","grant"),("anchor","append"),("pin","ack")):
            run(role,op,as_role="authority",deny=True)
        print("PHASE11_DISTINCT_UID_KEY_CUSTODY_PASS roles=5 denials="+str(sum(v["denials"] for v in probes.values())),flush=True)
        print("PHASE11_CROSS_ROLE_OPERATION_DENIAL_PASS checks=4",flush=True)
        # A fully compromised authority signing key may propose anything.
        # Independently validate JWT, grants, actual authenticator assertions.
        headers=token();tok=policy.verifier.verify(headers)
        event={"type":"BEGIN_AUTH","handle":secrets.token_hex(32),"token":tok.token_sha256,
               "intent":INTENT,"expires":int(time.time())+45,"role":"backup","challenge":secrets.token_hex(32)}
        submit(event,token(sub="not-owner"),deny=True)
        submit({**event,"token":"a"*64},headers,deny=True)
        submit(event,headers)
        # Reuse the prior fixture's actual ES256 response construction, without
        # constructing a shared-key recovery journal.
        from test_phase10_recovery import RecoveryTests
        _,opts,_=policy.options(bytes(backup[1]).hex(),event["challenge"])
        finish={"type":"AUTH","handle":event["handle"],"token":event["token"],"intent":INTENT,
                "response":RecoveryTests.response(None,opts,primary)}
        submit(finish,headers,deny=True)
        finish["response"]=RecoveryTests.response(None,opts,backup)
        submit(finish,headers)
        submit(finish,headers,deny=True)
        submit({"type":"RECOVER","destination":"a"*64,"grants":[]},deny=True)
        print("PHASE11_COMPROMISED_AUTHORITY_CONTAINMENT_PASS jwt=2 assertion=1 replay=1 grant=1",flush=True)
        # Revocation and independent dual-approved replacement.
        submit({"type":"REVOKE","role":"primary","grants":grants("REVOKE",{"role":"primary"},False)})
        headers=token();tok=policy.verifier.verify(headers)
        detail={"role":"primary","credential":bytes(new[1]).hex()}
        dual=grants("REPLACE",detail)
        event={"type":"BEGIN_REPLACE","handle":secrets.token_hex(32),"token":tok.token_sha256,
               "intent":INTENT,"expires":int(time.time())+40,"role":"backup","challenge":secrets.token_hex(32),
               "target":"primary","candidate":detail["credential"],"candidate_challenge":secrets.token_hex(32),
               "grants":[dual[0],dual[0]]}
        submit(event,headers,deny=True);event["grants"]=dual;submit(event,headers)
        _,o,_=policy.options(bytes(backup[1]).hex(),event["challenge"])
        _,p,_=policy.options(bytes(new[1]).hex(),event["candidate_challenge"])
        finish={"type":"REPLACE","handle":event["handle"],"token":event["token"],"intent":INTENT,
                "response":RecoveryTests.response(None,o,backup,2),
                "candidate_response":RecoveryTests.response(None,p,new)}
        submit(finish,headers)
        state=run("authority","sync",{"proof":proof,"rows":current()})["state"]
        require(state["devices"]["backup"]["counter"]==2 and state["devices"]["primary"]["counter"]==1
                and policy.device(bytes(primary[1]).hex())["id"] in state["ids"],"replacement/tombstones")
        old=proof
        # Commit emergency revocation, deliberately withhold pin ACK.
        ar=submit({"type":"REVOKE","role":"ALL","grants":grants("REVOKE",{"role":"ALL"},False)},ack=False)
        run("anchor","history",{"proof":old},deny=True)
        submit({"type":"RECOVER","destination":"a"*64,"grants":[]},deny=True,old=old)
        # ACK only the exact signed receipt retained from the successful call.
        # Never derive a missing pin by scanning the advanced anchor.
        proof=run("pin","ack",{"prior":policy.proof(bytes.fromhex(old))["pin"],"anchor":ar})["proof"]
        require(run("pin","proof")["proof"]==proof,"durable pin on fresh exec")
        run("pin","ack",{"prior":policy.proof(bytes.fromhex(old))["pin"],"anchor":ar},deny=True)
        run("anchor","history",{"proof":old},deny=True)
        print("PHASE11_INDEPENDENT_DURABLE_PIN_PASS stale_and_unacknowledged_hold=1",flush=True)
        destination=digest(str(root/"authority"/"scratch").encode())
        submit({"type":"RECOVER","destination":destination,"grants":grants("RECOVER",{"destination":"b"*64})},deny=True)
        submit({"type":"RECOVER","destination":destination,"grants":grants("RECOVER",{"destination":destination})})
        rows=current();result=run("authority","recover",{"proof":proof,"rows":rows})
        require(all(d["revoked"] for d in result["state"]["devices"].values())
                and result["state"]["pending"] is None
                and result["state"]["devices"]["backup"]["counter"]==2
                and result["state"]["devices"]["primary"]["counter"]==1
                and result["state"]["revision"]==5,"recovery revocation/counter preservation")
        run("authority","recover",{"proof":proof,"rows":rows},deny=True)
        run("authority","sync",{"proof":proof,"rows":rows[:-1]},deny=True)
        headers=token();tok=policy.verifier.verify(headers)
        for role in ("primary","backup"):
            submit({"type":"BEGIN_AUTH","handle":secrets.token_hex(32),"token":tok.token_sha256,
                    "intent":INTENT,"expires":int(time.time())+30,"role":role,"challenge":secrets.token_hex(32)},headers,deny=True)
        print("PHASE11_FRESH_RECOVERY_EMERGENCY_HOLD_PASS sequence="+str(result["sequence"])+" revision=5",flush=True)
        print("VAULT_PHASE11_INDEPENDENT_CUSTODY_PASS",flush=True)


if __name__=="__main__":
    if len(sys.argv)==5 and sys.argv[1]=="child":
        try:print(canonical(child(Path(sys.argv[2]),sys.argv[3],sys.argv[4])).decode())
        except (ValueError,PermissionError) as exc:
            print("DENIED:"+str(exc),file=sys.stderr);sys.exit(2)
    elif len(sys.argv)==1:main()
    else:raise SystemExit("invalid fixture invocation")
