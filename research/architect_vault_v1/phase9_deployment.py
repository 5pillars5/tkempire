"""Phase 9 synthetic deployment boundaries. Never a production launcher.

Only TEST-NET endpoints in actual isolated network namespaces are supported.
Signed grants authorize bounded fixture actions, not installation or real keys.
Rendered units are intentionally non-startable.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import ssl
import stat
import subprocess
import time
from contextlib import contextmanager
from private_spool import canonical,digest,strict_json,sha
from phase7_witness import signed,verify,kid,nonce,inttime
from phase8_transport import (WINDOW,TLS_NAME,bounded,header_for,check_request,
    response_for,check_response,read_frame,send_frame)

GRANT=b"vault-synthetic-activation-grant-v1\x00"
ROLE_BLOB="04e8d0047d7799139e9d29d29ec6a3693e24e2ba"
ROLES_PATH=Path(__file__).with_name("activation_design")/"roles.json"
ENDPOINTS={"vault_reader":("fixture-nyc1","192.0.2.1","192.0.2.2"),
           "auth_authority":("fixture-nyc2","192.0.2.2","192.0.2.1"),
           "witness_authority":("fixture-nyc2","192.0.2.2","192.0.2.1")}
CFG_FIELDS={"version","mode","role","host","epoch","release_sha256","namespace","host_namespace","local","peer","port","root","uid","gid"}
GRANT_FIELDS={"version","mode","action","role","host","epoch","release_sha256","config_sha256","namespace","issued_at","expires_at","nonce","owner"}
SAFE_PATH=re.compile(r"/(?:[A-Za-z0-9_.-]+/)*[A-Za-z0-9_.-]+")
EPOCH=re.compile(r"[A-Za-z0-9_-]{24,64}")

def integer(n,lo,hi):
    if type(n) is not int or not lo<=n<=hi:raise ValueError("fixture integer")
    return n

def role_profiles():
    raw=ROLES_PATH.read_bytes()
    blob=hashlib.sha1(b"blob "+str(len(raw)).encode()+b"\0"+raw).hexdigest()
    if blob!=ROLE_BLOB:raise ValueError("role policy blob drift")
    r=strict_json(raw)
    if r["activation_allowed"] is not False:raise ValueError("inactive policy")
    return {x["role"]:x for x in r["roles"]}

def release_digest():
    """Exact synthetic source manifest; not a host or dependency attestation."""
    root=Path(__file__).resolve().parent
    files=sorted([*root.glob("*.py"),*root.glob("*.mjs"),*root.glob("requirements-fixtures.txt"),*root.glob("activation_design/*")])
    return digest(canonical({str(f.relative_to(root)):digest(f.read_bytes()) for f in files if f.is_file()}))

def validate_config(c):
    if not isinstance(c,dict) or set(c)!=CFG_FIELDS or type(c["version"]) is not int or c["version"]!=1 or c["mode"]!="SYNTHETIC_ONLY":raise ValueError("fixture config schema")
    if c["role"] not in ENDPOINTS or (c["host"],c["local"],c["peer"])!=ENDPOINTS[c["role"]]:raise ValueError("fixture endpoint scope")
    if not isinstance(c["epoch"],str) or not EPOCH.fullmatch(c["epoch"]):raise ValueError("fixture epoch")
    if sha(c["release_sha256"])!=release_digest():raise ValueError("fixture source digest mismatch")
    integer(c["namespace"],1,2**53-1);integer(c["host_namespace"],1,2**53-1);integer(c["port"],1024,65535)
    integer(c["uid"],1,2**31-1);integer(c["gid"],1,2**31-1)
    if not isinstance(c["root"],str) or not SAFE_PATH.fullmatch(c["root"]):raise ValueError("fixture root")
    path=Path(c["root"])
    if any(x in (".","..") for x in c["root"].split("/")) or not any(path.is_relative_to(Path(x)) for x in ("/tmp","/run","/var/tmp")) or path in (Path("/tmp"),Path("/run"),Path("/var/tmp")):raise ValueError("fixture path scope")
    if path.resolve(strict=True)!=path or not path.is_dir():raise ValueError("fixture canonical directory")
    return c

def make_grant(c,owner,*,now,expires,challenge,action):
    validate_config(c)
    if action not in ("render","namespace_rpc"):raise ValueError("fixture action")
    return signed(GRANT,{"version":1,"mode":"SYNTHETIC_ONLY","action":action,"role":c["role"],"host":c["host"],
        "epoch":c["epoch"],"release_sha256":c["release_sha256"],"config_sha256":digest(canonical(c)),
        "namespace":c["namespace"],"issued_at":inttime(now),"expires_at":inttime(expires),"nonce":sha(challenge),"owner":kid(owner.public_key())},owner)

def verify_grant(raw,c,owner,now,action):
    validate_config(c);inttime(now)
    if action not in ("render","namespace_rpc"):raise ValueError("fixture action")
    g=verify(GRANT,raw,owner)
    if set(g)!=GRANT_FIELDS or type(g["version"]) is not int or g["version"]!=1 or g["mode"]!="SYNTHETIC_ONLY" or g["action"]!=action or g["owner"]!=kid(owner):raise ValueError("grant authority")
    for k in ("role","host","epoch","release_sha256","namespace"):
        if g[k]!=c[k] or (k=="namespace" and type(g[k]) is not int):raise ValueError("grant binding")
    if g["config_sha256"]!=digest(canonical(c)):raise ValueError("grant config binding")
    sha(g["nonce"]);start=inttime(g["issued_at"]);end=inttime(g["expires_at"])
    if not start<=now<end or not 1<=end-start<=60:raise ValueError("grant expiry")
    return g

class GrantLedger:
    """Private fixture ledger; no automatic clearing or reinitialization."""
    def __init__(self,path,*,owner,scope,create=False):
        self.path=Path(path);self.config=canonical({"owner":kid(owner),"scope":sha(scope)})
        parent=self.path.parent
        if not parent.is_absolute() or parent.resolve(strict=True)!=parent or parent.stat().st_uid!=os.geteuid() or stat.S_IMODE(parent.stat().st_mode)!=0o700:raise ValueError("grant ledger directory")
        if create:
            fd=os.open(self.path,os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_WRONLY,0o600);os.close(fd)
            with self.connection(check=False) as db:
                db.executescript("CREATE TABLE config(value BLOB NOT NULL); CREATE TABLE grants(nonce TEXT PRIMARY KEY, digest TEXT NOT NULL); CREATE TABLE clock(t INTEGER NOT NULL);")
                db.execute("INSERT INTO config VALUES(?)",(self.config,));db.execute("INSERT INTO clock VALUES(0)")
        with self.connection():pass
        s=self.path.stat();self.identity=(s.st_dev,s.st_ino)
    @contextmanager
    def connection(self,check=True):
        s=self.path.lstat()
        if not stat.S_ISREG(s.st_mode) or stat.S_IMODE(s.st_mode)!=0o600 or s.st_nlink!=1 or s.st_uid!=os.geteuid() or getattr(self,"identity",(s.st_dev,s.st_ino))!=(s.st_dev,s.st_ino):raise ValueError("grant ledger object")
        db=sqlite3.connect(self.path.as_uri()+"?mode=rw",uri=True,isolation_level=None,timeout=2)
        try:
            db.execute("PRAGMA synchronous=FULL")
            if check and db.execute("SELECT value FROM config").fetchall()!=[(self.config,)]:raise ValueError("grant ledger scope")
            yield db
        finally:db.close()
    def consume(self,raw,c,owner,now,action):
        if self.config!=canonical({"owner":kid(owner),"scope":digest(canonical(c))}):raise ValueError("grant ledger scope")
        g=verify_grant(raw,c,owner,now,action)
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            old=db.execute("SELECT t FROM clock").fetchall()
            if len(old)!=1 or now<old[0][0]:raise ValueError("grant clock rollback")
            if db.execute("SELECT count(*) FROM grants").fetchone()[0]>=1024:raise ValueError("grant ledger capacity")
            try:db.execute("INSERT INTO grants VALUES(?,?)",(g["nonce"],digest(raw)))
            except sqlite3.IntegrityError as exc:raise ValueError("grant replay") from exc
            db.execute("UPDATE clock SET t=?",(now,));db.execute("COMMIT")
            if db.execute("SELECT digest FROM grants WHERE nonce=?",(g["nonce"],)).fetchall()!=[(digest(raw),)]:raise ValueError("grant readback")
        return g

def render_unit(c,raw,owner,now):
    """Render a strictly inactive, reviewable unit. Never install or enable."""
    verify_grant(raw,c,owner,now,"render")
    profile=role_profiles()[c["role"]];root=Path(c["root"])
    own=root/"own";other=root/"other";marker=root/"approval-disabled"
    for d in (own,other):
        if not d.is_dir() or d.resolve(strict=True)!=d:raise ValueError("fixture directory boundary")
    # Numeric user and group and verified paths avoid newline/unit injection.
    return "\n".join([
        "# SYNTHETIC DESIGN ONLY - NEVER INSTALL",
        "[Unit]",f"Description=Architect Vault {c['role']} inactive fixture",f"ConditionPathExists={marker}",
        "StartLimitIntervalSec=300","StartLimitBurst=3","",
        "[Service]","Type=exec",f"User={c['uid']}",f"Group={c['gid']}","UMask=0077","ExecStart=/bin/false","Restart=no",
        "TimeoutStartSec=30s","TimeoutStopSec=15s","NoNewPrivileges=yes","CapabilityBoundingSet=","AmbientCapabilities=",
        "ProtectSystem=strict","ProtectHome=yes","PrivateTmp=yes","PrivateDevices=yes","ProtectKernelTunables=yes",
        "ProtectKernelModules=yes","ProtectKernelLogs=yes","ProtectControlGroups=yes","ProtectClock=yes","RestrictSUIDSGID=yes",
        "RestrictRealtime=yes","RestrictNamespaces=yes","LockPersonality=yes","SystemCallArchitectures=native","MemoryDenyWriteExecute=yes",
        "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6","IPAddressDeny=any",f"IPAddressAllow={c['peer']}/32",
        f"ReadOnlyPaths={root}",f"ReadWritePaths={own}",f"InaccessiblePaths={other}",
        f"CPUQuota={profile['cpu_quota_percent']}%",f"MemoryHigh={profile['memory_high_mib']}M",f"MemoryMax={profile['memory_max_mib']}M",
        f"TasksMax={profile['tasks_max']}","LimitNOFILE=256","LimitCORE=0","StandardOutput=journal","StandardError=journal",""
    ])

def require_namespace(c):
    validate_config(c)
    if (os.geteuid(),os.getegid())!=(c["uid"],c["gid"]) or os.geteuid()==0 or os.getgroups():raise ValueError("fixture process identity")
    current=os.stat("/proc/self/ns/net").st_ino
    if current!=c["namespace"] or current==c["host_namespace"]:raise ValueError("independent fixture network namespace required")
    def ip(*args):
        return json.loads(subprocess.run(["/usr/sbin/ip","-j",*args],capture_output=True,check=True,text=True,timeout=2).stdout)
    links=ip("address","show")
    if {x["ifname"] for x in links}!={"lo","vlt0"}:raise ValueError("fixture interface boundary")
    link=next(x for x in links if x["ifname"]=="vlt0")
    ipv4=[(x["local"],x["prefixlen"]) for x in link["addr_info"] if x["family"]=="inet"]
    if ipv4!=[(c["local"],30)]:raise ValueError("fixture address boundary")
    routes=ip("-4","route","show","table","main")
    if len(routes)!=1 or routes[0].get("dst")!="192.0.2.0/30" or routes[0].get("dev")!="vlt0" or routes[0].get("gateway") is not None:raise ValueError("fixture route boundary")
    if any(x.get("dst")=="default" for x in ip("-6","route","show","table","main")):raise ValueError("fixture IPv6 default route")

class NamespaceServer:
    """Separate fixture adapter: no changes to original loopback transport."""
    def __init__(self,*,c,grant,owner,ledger,context,client_pin,scope,role,client_public,server_key,nonces,clock,handlers):
        if c["role"] not in ("auth_authority","witness_authority") or role!=("auth" if c["role"]=="auth_authority" else "witness"):raise ValueError("fixture server role")
        require_namespace(c);g=ledger.consume(grant,c,owner,clock(),"namespace_rpc");self.expires=g["expires_at"]
        if context.verify_mode!=ssl.CERT_REQUIRED or context.minimum_version!=ssl.TLSVersion.TLSv1_3 or context.maximum_version!=ssl.TLSVersion.TLSv1_3 or kid(client_public)==kid(server_key.public_key()):raise ValueError("fixture TLS policy")
        if set(handlers)!={"latest","advance"} or not all(callable(x) for x in handlers.values()):raise ValueError("fixture dispatch")
        self.c=dict(c);self.context=context;self.pin=sha(client_pin);self.scope=sha(scope);self.role=role
        self.public=client_public;self.key=server_key;self.nonces=nonces;self.clock=clock;self.handlers=handlers
        self.socket=socket.socket(socket.AF_INET,socket.SOCK_STREAM)
        try:self.socket.bind((c["local"],c["port"]));self.socket.listen(4);self.socket.settimeout(10)
        except Exception:self.socket.close();raise
    def close(self):self.socket.close()
    def serve_once(self):
        if self.clock()>=self.expires:raise ValueError("fixture grant expired")
        conn,address=self.socket.accept()
        with conn:
            if address[0]!=self.c["peer"]:raise ValueError("fixture peer address")
            deadline=time.monotonic()+WINDOW;conn.settimeout(WINDOW)
            with self.context.wrap_socket(conn,server_side=True) as peer:
                if digest(peer.getpeercert(binary_form=True))!=self.pin:raise ValueError("fixture peer certificate")
                raw,payload=read_frame(peer,deadline);now=self.clock()
                if now>=self.expires:raise ValueError("fixture grant expired")
                body=check_request(raw,payload,scope=self.scope,role=self.role,public=self.public,now=now)
                if body["operation"] not in self.handlers:raise ValueError("fixture RPC operation")
                self.nonces.accept(body,now)
                result=bounded(self.handlers[body["operation"]](payload,body,now))
                end=self.clock()
                if end>=self.expires:raise ValueError("fixture grant expired after dispatch")
                send_frame(peer,response_for(raw,body,result,self.key,end),result,deadline)

class NamespaceClient:
    def __init__(self,*,c,grant,owner,ledger,context,server_pin,scope,role,private,server_public,clock):
        if c["role"]!="vault_reader" or role not in ("auth","witness"):raise ValueError("fixture client role")
        require_namespace(c);g=ledger.consume(grant,c,owner,clock(),"namespace_rpc");self.expires=g["expires_at"]
        if context.verify_mode!=ssl.CERT_REQUIRED or not context.check_hostname or context.minimum_version!=ssl.TLSVersion.TLSv1_3 or context.maximum_version!=ssl.TLSVersion.TLSv1_3 or kid(private.public_key())==kid(server_public):raise ValueError("fixture client TLS policy")
        self.c=dict(c);self.context=context;self.pin=sha(server_pin);self.scope=sha(scope);self.role=role
        self.private=private;self.public=server_public;self.clock=clock
    def call(self,operation,payload,*,request_nonce=None,issued_at=None):
        now=self.clock()
        if now>=self.expires:raise ValueError("fixture grant expired")
        raw=header_for(scope=self.scope,role=self.role,operation=operation,request_nonce=request_nonce or nonce(),issued_at=now if issued_at is None else issued_at,payload=payload,private=self.private)
        body=check_request(raw,payload,scope=self.scope,role=self.role,public=self.private.public_key(),now=now)
        deadline=time.monotonic()+WINDOW
        with socket.create_connection((self.c["peer"],self.c["port"]),timeout=WINDOW,source_address=(self.c["local"],0)) as conn:
            if conn.getpeername()[0]!=self.c["peer"] or conn.getsockname()[0]!=self.c["local"]:raise ValueError("fixture endpoint binding")
            remain=deadline-time.monotonic()
            if remain<=0:raise TimeoutError("fixture connect deadline")
            conn.settimeout(remain)
            with self.context.wrap_socket(conn,server_hostname=TLS_NAME) as peer:
                if digest(peer.getpeercert(binary_form=True))!=self.pin:raise ValueError("fixture server pin")
                send_frame(peer,raw,payload,deadline);response,result=read_frame(peer,deadline)
        end=self.clock()
        if end>=self.expires:raise ValueError("fixture grant expired")
        return check_response(response,result,raw,body,self.public,end)
