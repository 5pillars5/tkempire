"""Disposable GitHub-hosted Linux runner only. No service installation.

Creates two private network namespaces and one temporary systemd transient
unit; no host routes, firewall changes, production files or provider access.
All keys are generated synthetic fixtures and removed with scratch.
"""
import json
import os
from pathlib import Path
import pwd
import secrets
import select
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import time
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey,Ed25519PublicKey
from private_spool import canonical,digest,strict_json
from signed_archive import ZERO
from phase7_auth_anchor import AuthAuthority,AuthGuard
from phase8_transport import fixture_certificates,Nonces,RemoteAuth,auth_handlers
from phase9_deployment import (GrantLedger,NamespaceServer,NamespaceClient,make_grant,
    render_unit,release_digest,ENDPOINTS)

SCOPE=digest(b"phase9 synthetic namespace authority")
EPOCH="synthetic-namespace-enforcement-v1"
IP="/usr/sbin/ip"
SET="/usr/bin/setpriv"
ENV={"PATH":"/usr/sbin:/usr/bin:/sbin:/bin","LANG":"C.UTF-8"}
PORT=18443

def require(ok,label):
    if not ok:raise AssertionError(label)

def pub(raw):return Ed25519PublicKey.from_public_bytes(bytes.fromhex(raw))
def priv(raw):return Ed25519PrivateKey.from_private_bytes(bytes.fromhex(raw))
def pubhex(k):return k.public_key().public_bytes_raw().hex()
def privhex(k):return k.private_bytes_raw().hex()

def run(*args,timeout=30,check=True):
    r=subprocess.run([str(x) for x in args],env=ENV,capture_output=True,text=True,timeout=timeout)
    if check and r.returncode:raise RuntimeError((str(args[0]),r.returncode,r.stdout[-1600:],r.stderr[-1600:]))
    return r

def contexts_for(d,server=False,certificate="client"):
    c=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER if server else ssl.PROTOCOL_TLS_CLIENT)
    c.minimum_version=c.maximum_version=ssl.TLSVersion.TLSv1_3
    c.verify_mode=ssl.CERT_REQUIRED
    c.load_verify_locations(cafile=d/"ca.pem")
    if server:c.load_cert_chain(d/"server.pem",d/"server.key")
    elif certificate:c.load_cert_chain(d/(certificate+".pem"),d/(certificate+".key"))
    return c

def private_file(path,data,who):
    path.write_bytes(data);os.chown(path,who.pw_uid,who.pw_gid);path.chmod(0o600)

def child(side,d):
    x=strict_json((d/"fixture.json").read_bytes());c=x["config"];owner=pub(x["owner"])
    clock=lambda:x["stamp"]
    ledger=GrantLedger(d/"grant.sqlite",owner=owner,scope=digest(canonical(c)),create=True)
    native_owner=pub(x["native_owner"])
    if side=="server":
        authority=AuthAuthority(d/"history",forbidden_roots=[d/"forbid1",d/"forbid2",d/"forbid3"],
            scope=SCOPE,owner_public=native_owner,private=priv(x["native_private"]),create=True)
        state={"scope":SCOPE,"counter":0,"revision":1,"revoked":0,"highwater":0,"grant":None,"pending":[]}
        authority.advance(ZERO,state,clock())
        nonces=Nonces(d/"nonces.sqlite",scope=SCOPE,role="auth",client_public=pub(x["client_public"]),create=True)
        server=NamespaceServer(c=c,grant=x["grant"].encode(),owner=owner,ledger=ledger,
            context=contexts_for(d,server=True),client_pin=x["client_pin"],scope=SCOPE,role="auth",
            client_public=pub(x["client_public"]),server_key=priv(x["rpc_private"]),nonces=nonces,clock=clock,handlers=auth_handlers(authority))
        print("NAMESPACE_SERVER_READY",flush=True)
        try:
            for i in range(4):server.serve_once()
            for label in ("replay","certificate","signature","missing-certificate"):
                try:server.serve_once()
                except (ValueError,ssl.SSLError,EOFError,OSError) as exc:
                    # Require rejection at the expected server-side boundary.
                    if label=="replay":require("replay" in str(exc).lower(),label)
                    elif label=="certificate":require("certificate" in str(exc).lower(),label)
                    elif label=="signature":require(isinstance(exc,ValueError),label)
                    else:require(isinstance(exc,ssl.SSLError),label)
                    print("NAMESPACE_DENIED_"+label.upper().replace("-","_"),flush=True)
                else:raise AssertionError("unexpected accepted "+label)
            require(authority.audit()["sequence"]==2,"native authority sequence")
            print("VAULT_NAMESPACE_SERVER_PASS native_sequence=2 accepted=4 denied=4",flush=True)
        finally:server.close()
    else:
        client=NamespaceClient(c=c,grant=x["grant"].encode(),owner=owner,ledger=ledger,
            context=contexts_for(d),server_pin=x["server_pin"],scope=SCOPE,role="auth",
            private=priv(x["rpc_private"]),server_public=pub(x["server_public"]),clock=clock)
        remote=RemoteAuth(client);guard=AuthGuard(scope=SCOPE,owner_public=native_owner,public=pub(x["native_public"]),
            latest=remote.latest,advance=remote.advance,clock=clock)
        old=guard.latest();state=dict(guard.receipt(old)["state"],counter=1,highwater=clock())
        new=guard.advance(old,state);require(guard.receipt(new)["sequence"]==2,"native receipt")
        payload=canonical({"nonce":"a"*64,"now":clock()})
        client.call("latest",payload,request_nonce="b"*64)
        def denied(label,fn):
            try:fn()
            except (ValueError,ssl.SSLError,EOFError,OSError):pass
            else:raise AssertionError("unexpected accepted "+label)
        denied("replay",lambda:client.call("latest",payload,request_nonce="b"*64))
        client.context=contexts_for(d,certificate="other")
        denied("certificate",lambda:client.call("latest",payload))
        client.context=contexts_for(d);original=client.private;client.private=Ed25519PrivateKey.generate()
        denied("signature",lambda:client.call("latest",payload))
        client.private=original;client.context=contexts_for(d,certificate=None)
        denied("missing certificate",lambda:client.call("latest",payload))
        client.context=contexts_for(d);client.clock=lambda:x["stamp"]+60
        try:client.call("latest",payload)
        except ValueError as exc:require("expired" in str(exc),"grant expiry")
        else:raise AssertionError("expired grant accepted")
        print("VAULT_NAMESPACE_CLIENT_PASS native_receipt=2 expiry_denied=1",flush=True)

def ready(process,marker):
    if not select.select([process.stdout],[],[],12)[0]:raise TimeoutError(marker)
    line=process.stdout.readline().strip()
    if line!=marker:raise RuntimeError((marker,line,process.poll()))

def main():
    if os.geteuid()!=0 or os.environ.get("VAULT_DISPOSABLE_CI")!="github-hosted" or os.environ.get("GITHUB_ACTIONS")!="true":raise SystemExit("disposable GitHub-hosted root runner only")
    require(Path("/sys/fs/cgroup/cgroup.controllers").is_file(),"cgroup v2 required")
    require(Path("/run/systemd/system").is_dir(),"systemd required")
    reader,authority=[pwd.getpwnam(x) for x in ("daemon","nobody")]
    require(reader.pw_uid!=authority.pw_uid and reader.pw_gid!=authority.pw_gid,"distinct fixture identities")
    tag="vlt9-"+secrets.token_hex(5);left=tag+"-a";right=tag+"-b";unit=tag+"-sandbox"
    children=[];names=[]
    with tempfile.TemporaryDirectory(prefix="vault-phase9-",dir="/run") as temp:
        root=Path(temp);root.chmod(0o711)
        try:
            code=root/"code";shutil.copytree(Path(__file__).resolve().parent,code,ignore=shutil.ignore_patterns("__pycache__"))
            for f in [code,*code.rglob("*")]:f.chmod(0o755 if f.is_dir() else 0o644)
            venv=root/"venv";shutil.copytree(Path(sys.prefix),venv,symlinks=True)
            for f in [venv,*venv.rglob("*")]:
                if not f.is_symlink():f.chmod(0o755 if f.is_dir() or os.access(f,os.X_OK) else 0o644)
            py=venv/"bin/python"
            script=code/Path(__file__).name
            require(release_digest()==run(py,"-B","-c","import sys;sys.path.insert(0,sys.argv[1]);from phase9_deployment import release_digest;print(release_digest())",code).stdout.strip(),"scratch source identity")
            host_ns=os.stat("/proc/self/ns/net").st_ino
            for ns in (left,right):run(IP,"netns","add",ns);names.append(ns)
            # Create both veth endpoints inside the isolated pair, never on the host.
            run(IP,"-n",left,"link","add","vlt0","type","veth","peer","name","vlt1","netns",right)
            run(IP,"-n",right,"link","set","vlt1","name","vlt0")
            for ns,address in ((left,"192.0.2.1/30"),(right,"192.0.2.2/30")):
                run(IP,"-n",ns,"address","add",address,"dev","vlt0")
                run(IP,"-n",ns,"link","set","lo","up");run(IP,"-n",ns,"link","set","vlt0","up")
            netids=[os.stat("/run/netns/"+n).st_ino for n in (left,right)]
            require(len(set([host_ns,*netids]))==3,"distinct network namespaces")
            owner,native_owner,native_key,rpc_client,rpc_server=[Ed25519PrivateKey.generate() for _ in range(5)]
            tls=root/"tls";tls.mkdir(mode=0o700);certs=fixture_certificates(tls)
            stamp=int(time.time());rel=release_digest()
            configs={}
            for side,role,who,nsid in (("client","vault_reader",reader,netids[0]),("server","auth_authority",authority,netids[1])):
                d=root/side;d.mkdir(mode=0o700);os.chown(d,who.pw_uid,who.pw_gid)
                for sub in (("own","other") if side=="client" else ("history","forbid1","forbid2","forbid3")):
                    q=d/sub;q.mkdir(mode=0o700);os.chown(q,who.pw_uid,who.pw_gid)
                host,local,peer=ENDPOINTS[role]
                c={"version":1,"mode":"SYNTHETIC_ONLY","role":role,"host":host,"epoch":EPOCH,
                    "release_sha256":rel,"namespace":nsid,"host_namespace":host_ns,"local":local,"peer":peer,
                    "port":PORT,"root":str(d),"uid":who.pw_uid,"gid":who.pw_gid}
                grant=make_grant(c,owner,now=stamp,expires=stamp+60,challenge=secrets.token_hex(32),action="namespace_rpc")
                data={"config":c,"grant":grant.decode(),"stamp":stamp,"owner":pubhex(owner),"native_owner":pubhex(native_owner)}
                private_file(d/"ca.pem",certs["ca"].read_bytes(),who)
                for name in (("client","other") if side=="client" else ("server",)):
                    for field,ext in (("cert",".pem"),("key",".key")):private_file(d/(name+ext),certs[name][field].read_bytes(),who)
                if side=="client":data.update(rpc_private=privhex(rpc_client),native_public=pubhex(native_key),server_public=pubhex(rpc_server),server_pin=certs["server"]["pin"])
                else:data.update(rpc_private=privhex(rpc_server),native_private=privhex(native_key),client_public=pubhex(rpc_client),client_pin=certs["client"]["pin"])
                private_file(d/"fixture.json",canonical(data),who);configs[side]=c
            def prefix(ns,who):return [IP,"netns","exec",ns,SET,"--reuid",str(who.pw_uid),"--regid",str(who.pw_gid),"--clear-groups"]
            server=subprocess.Popen([*prefix(right,authority),str(py),"-B",str(script),"server",str(root/"server")],env=ENV,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
            children.append(server);ready(server,"NAMESPACE_SERVER_READY")
            client=run(*prefix(left,reader),py,"-B",script,"client",root/"client",timeout=35)
            require("VAULT_NAMESPACE_CLIENT_PASS" in client.stdout,"actual client evidence");print(client.stdout.strip(),flush=True)
            out,err=server.communicate(timeout=15);require(server.returncode==0 and "VAULT_NAMESPACE_SERVER_PASS" in out,("server evidence",out,err[-2000:]))
            print(out.strip(),flush=True)
            print("VAULT_NAMESPACE_MTLS_PASS distinct_namespaces=2 distinct_uids=2 native_auth=1",flush=True)

            # Independently test the exact rendered sandbox service directives.
            c=configs["client"];d=root/"client"
            render=make_grant(c,owner,now=stamp,expires=stamp+60,challenge=secrets.token_hex(32),action="render")
            unit_text=render_unit(c,render,owner.public_key(),stamp)
            require("ExecStart=/bin/false" in unit_text and "[Install]" not in unit_text,"inactive template")
            unitfile=root/"vault-inactive.service";unitfile.write_text(unit_text);unitfile.chmod(0o644)
            run("/usr/bin/systemd-analyze","verify",unitfile,timeout=20)
            print("VAULT_RENDERED_UNIT_VERIFY_PASS",flush=True)
            # Both forbidden objects are genuinely accessible outside the sandbox.
            private_file(d/"other"/"visible",b"outside baseline",reader)
            private_file(d/"readonly",b"outside baseline",reader)
            baseline='from pathlib import Path;import sys;p=Path(sys.argv[1]);assert (p/"other/visible").read_bytes();(p/"readonly").write_bytes(b"baseline")'
            run(*prefix(left,reader),"/usr/bin/python3","-I","-B","-c",baseline,d)
            # Positive baseline for both network endpoints, one allowed, one denied.
            echo='import socket,sys;s=socket.socket();s.bind((sys.argv[1],18444));s.listen(8);print("ECHO_READY",flush=True)\nwhile True:\n c,_=s.accept()\n with c:\n  if c.recv(1)==b"x":c.sendall(b"y")'
            for ns,who,address in ((right,authority,"192.0.2.2"),(left,reader,"127.0.0.1")):
                q=subprocess.Popen([*prefix(ns,who),"/usr/bin/python3","-I","-B","-c",echo,address],env=ENV,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
                children.append(q);ready(q,"ECHO_READY")
            baseline_net='import socket\nfor a in ("192.0.2.2","127.0.0.1"):\n with socket.create_connection((a,18444),timeout=2) as s:s.sendall(b"x");assert s.recv(1)==b"y"'
            run(*prefix(left,reader),"/usr/bin/python3","-I","-B","-c",baseline_net)
            # Never install the rendered unit. Use its [Service] properties in
            # one uniquely named transient test unit with a fixed probe executable.
            service=unit_text.split("[Service]\n",1)[1]
            props=[line for line in service.splitlines() if line and not line.startswith(("#","ExecStart=","Type=","StandardOutput=","StandardError="))]
            # --pipe carries the fixed test workload output to CI, not the journal.
            require("IPAddressDeny=any" in props and "IPAddressAllow=192.0.2.2/32" in props,"network policy")
            require("ReadOnlyPaths="+str(d) in props and "ReadWritePaths="+str(d/"own") in props,"explicit role mount policy")
            args=["/usr/bin/systemd-run","--wait","--pipe","--collect","--unit="+unit,"--service-type=exec"]
            args.extend("--property="+x for x in props)
            args.extend(["--property=NetworkNamespacePath=/run/netns/"+left,
                "--property=RuntimeMaxSec=180s","--property=MemorySwapMax=0","--property=OOMPolicy=continue",
                "--property=KillMode=control-group","/usr/bin/python3","-I","-B",str(code/"phase9_sandbox_child.py"),str(d),str(reader.pw_uid),str(reader.pw_gid),str(netids[0])])
            result=run(*args,timeout=205,check=False)
            print(result.stdout.strip(),flush=True)
            print("VAULT_TRANSIENT_RESULT "+result.stderr[-4000:].strip(),flush=True)
            require(result.returncode==0,("transient sandbox exit",result.returncode,result.stderr[-4000:]))
            for marker in ("VAULT_EXPLICIT_READONLY_MOUNT_PASS","VAULT_SYSTEMD_SANDBOX_PASS","VAULT_CGROUP_CPU_PASS","VAULT_CGROUP_PIDS_PASS","VAULT_CGROUP_MEMORY_PASS","VAULT_SANDBOX_CGROUP_PASS"):
                require(any(line.startswith(marker) for line in result.stdout.splitlines()),"missing actual evidence "+marker)
            require((d/"readonly").read_bytes()==b"baseline" and (d/"other"/"visible").read_bytes()==b"outside baseline","forbidden files unchanged")
            print("VAULT_DISPOSABLE_LINUX_ENFORCEMENT_PASS",flush=True)
        finally:
            # Only our unique transient unit and namespaces; never broad cleanup.
            run("/usr/bin/systemctl","stop",unit+".service",timeout=20,check=False)
            for proc in children:
                if proc.poll() is None:
                    proc.terminate()
                    try:proc.wait(timeout=3)
                    except subprocess.TimeoutExpired:proc.kill();proc.wait(timeout=3)
                if proc.stdout:proc.stdout.close()
                if proc.stderr:proc.stderr.close()
            for ns in reversed(names):run(IP,"netns","del",ns,timeout=10)
if __name__=="__main__":
    if len(sys.argv)==3 and sys.argv[1] in ("server","client"):child(sys.argv[1],Path(sys.argv[2]))
    elif len(sys.argv)==1:main()
    else:raise SystemExit("fixture arguments")
