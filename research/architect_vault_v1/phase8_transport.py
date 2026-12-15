"""Actual loopback mutual TLS and signed authority RPC fixtures.

No installation, public listener, real credentials or production transport.
A pinned client certificate AND a distinct Ed25519 request key are required.
The server's durable nonce ledger is committed before dispatch; lost replies
must be reconciled through a new authenticated latest request, never replayed.
"""
import datetime as dt
import hashlib
import os
from pathlib import Path
import re
import socket
import sqlite3
import ssl
import struct
import threading
import time
from contextlib import contextmanager
from cryptography import x509
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.x509.oid import NameOID,ExtendedKeyUsageOID
from private_spool import canonical,digest,strict_json,sha
from phase7_witness import signed,verify,kid,nonce,inttime
from signed_archive import MAX_BUNDLE

REQUEST=b"vault-authority-rpc-request-v1\x00"
RESPONSE=b"vault-authority-rpc-response-v1\x00"
MAX_PAYLOAD=MAX_BUNDLE+8192
MAX_HEADER=8192
MAX_FRAME=MAX_PAYLOAD+MAX_HEADER+4
WINDOW=5
NONCE_LIMIT=4096
TLS_NAME="authority.example.test"
ROLE=re.compile(r"^[a-z][a-z0-9_-]{0,31}$")

def token(x):
    if not isinstance(x,str) or not ROLE.fullmatch(x):raise ValueError("RPC identifier")
    return x

def bounded(raw):
    if not isinstance(raw,bytes) or len(raw)>MAX_PAYLOAD:raise ValueError("RPC payload bounds")
    return raw

def frame(header,payload):
    if not 1<=len(header)<=MAX_HEADER:raise ValueError("RPC header bounds")
    body=struct.pack(">I",len(header))+header+bounded(payload)
    return struct.pack(">I",len(body))+body

def read_exact(sock,n,deadline):
    out=bytearray()
    while len(out)<n:
        remain=deadline-time.monotonic()
        if remain<=0:raise TimeoutError("RPC total deadline")
        sock.settimeout(remain)
        b=sock.recv(min(65536,n-len(out)))
        if not b:raise EOFError("truncated RPC frame")
        out.extend(b)
    return bytes(out)

def read_frame(sock,deadline):
    n=struct.unpack(">I",read_exact(sock,4,deadline))[0]
    if not 5<=n<=MAX_FRAME:raise ValueError("RPC frame bounds")
    h=struct.unpack(">I",read_exact(sock,4,deadline))[0]
    if not 1<=h<=MAX_HEADER or h>n-4 or n-4-h>MAX_PAYLOAD:raise ValueError("RPC header bounds")
    return read_exact(sock,h,deadline),read_exact(sock,n-4-h,deadline)

def send_frame(sock,header,payload,deadline):
    remain=deadline-time.monotonic()
    if remain<=0:raise TimeoutError("RPC total deadline")
    sock.settimeout(remain);sock.sendall(frame(header,payload))

def header_for(*,scope,role,operation,request_nonce,issued_at,payload,private):
    return signed(REQUEST,{"version":1,"scope":sha(scope),"role":token(role),"operation":token(operation),
        "nonce":sha(request_nonce),"issued_at":inttime(issued_at),"payload_sha256":digest(bounded(payload)),
        "key_id":kid(private.public_key())},private)

def check_request(raw,payload,*,scope,role,public,now):
    b=verify(REQUEST,raw,public)
    if set(b)!={"version","scope","role","operation","nonce","issued_at","payload_sha256","key_id"} or type(b["version"]) is not int or b["version"]!=1 or b["scope"]!=scope or b["role"]!=role or b["key_id"]!=kid(public) or b["payload_sha256"]!=digest(bounded(payload)):
        raise ValueError("RPC request binding")
    token(b["operation"]);sha(b["nonce"])
    if not 0<=inttime(now)-inttime(b["issued_at"])<=WINDOW:raise ValueError("RPC request freshness")
    return b

def response_for(request,body,payload,private,now):
    return signed(RESPONSE,{"version":1,"scope":body["scope"],"role":body["role"],"operation":body["operation"],
        "nonce":body["nonce"],"request_sha256":digest(request),"issued_at":inttime(now),
        "payload_sha256":digest(bounded(payload)),"key_id":kid(private.public_key())},private)

def check_response(raw,payload,request,body,public,now):
    b=verify(RESPONSE,raw,public)
    expected={"version":1,"scope":body["scope"],"role":body["role"],"operation":body["operation"],"nonce":body["nonce"],
              "request_sha256":digest(request),"payload_sha256":digest(bounded(payload)),"key_id":kid(public)}
    if set(b)!=set(expected)|{"issued_at"} or type(b["version"]) is not int or any(b[k]!=v for k,v in expected.items()) or not 0<=inttime(now)-inttime(b["issued_at"])<=WINDOW or b["issued_at"]<body["issued_at"]:
        raise ValueError("RPC response binding")
    return payload

class Nonces:
    """Private SQLite replay index with monotonic clock and bounded retention."""
    def __init__(self,path,*,scope,role,client_public,create=False):
        self.path=Path(path);self.config=canonical({"scope":sha(scope),"role":token(role),"client":kid(client_public)})
        root=self.path.parent
        if not root.is_absolute() or root.resolve(strict=True)!=root or root.stat().st_uid!=os.geteuid() or root.stat().st_mode&0o777!=0o700:
            raise ValueError("nonce private directory")
        if create:
            fd=os.open(self.path,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600);os.close(fd)
            with self.connection(check=False) as db:
                db.executescript("CREATE TABLE config(value BLOB NOT NULL); CREATE TABLE watermark(t INTEGER NOT NULL); CREATE TABLE nonces(n TEXT PRIMARY KEY,expires INTEGER NOT NULL);")
                db.execute("INSERT INTO config VALUES(?)",(self.config,));db.execute("INSERT INTO watermark VALUES(0)")
        with self.connection():pass
        s=self.path.stat();self.identity=(s.st_dev,s.st_ino)
    @contextmanager
    def connection(self,check=True):
        s=self.path.lstat()
        import stat
        if not stat.S_ISREG(s.st_mode) or s.st_uid!=os.geteuid() or s.st_mode&0o777!=0o600 or s.st_nlink!=1 or getattr(self,"identity",(s.st_dev,s.st_ino))!=(s.st_dev,s.st_ino):raise ValueError("nonce object boundary")
        db=sqlite3.connect(self.path.as_uri()+"?mode=rw",uri=True,isolation_level=None,timeout=2)
        try:
            db.execute("PRAGMA synchronous=FULL")
            if check and db.execute("SELECT value FROM config").fetchall()!=[(self.config,)]:raise ValueError("nonce scope")
            yield db
        finally:db.close()
    def accept(self,body,now):
        inttime(now)
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            old=db.execute("SELECT t FROM watermark").fetchall()
            if len(old)!=1 or now<old[0][0]:raise ValueError("RPC clock rollback")
            db.execute("DELETE FROM nonces WHERE expires<?",(now,))
            if db.execute("SELECT count(*) FROM nonces").fetchone()[0]>=NONCE_LIMIT:raise ValueError("RPC nonce capacity")
            try:db.execute("INSERT INTO nonces VALUES(?,?)",(body["nonce"],body["issued_at"]+WINDOW))
            except sqlite3.IntegrityError as exc:raise ValueError("RPC replay") from exc
            db.execute("UPDATE watermark SET t=?",(now,));db.execute("COMMIT")

def _write_private(root,name,raw):
    path=root/name;fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
    with os.fdopen(fd,"wb") as f:f.write(raw);f.flush();os.fsync(f.fileno())
    return path

def fixture_certificates(root):
    """Generate ephemeral CA, server, legitimate client and other valid client."""
    root=Path(root)
    if root.resolve(strict=True)!=root or root.stat().st_mode&0o777!=0o700:raise ValueError("fixture TLS directory")
    now=dt.datetime.now(dt.timezone.utc)
    ca=Ed25519PrivateKey.generate();ca_name=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,"Vault synthetic fixture CA")])
    def base(name,key,issuer):
        return x509.CertificateBuilder().subject_name(name).issuer_name(issuer).public_key(key.public_key()).serial_number(x509.random_serial_number()).not_valid_before(now-dt.timedelta(minutes=5)).not_valid_after(now+dt.timedelta(hours=2))
    cac=base(ca_name,ca,ca_name).add_extension(x509.BasicConstraints(ca=True,path_length=0),critical=True).add_extension(x509.KeyUsage(False,False,False,False,False,True,True,False,False),critical=True).sign(ca,None)
    ca_path=_write_private(root,"ca.pem",cac.public_bytes(serialization.Encoding.PEM));out={"ca":ca_path}
    for role in ("server","client","other"):
        key=Ed25519PrivateKey.generate();name=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,TLS_NAME if role=="server" else "fixture-"+role)])
        b=base(name,key,ca_name).add_extension(x509.BasicConstraints(ca=False,path_length=None),critical=True).add_extension(x509.KeyUsage(True,False,False,False,False,False,False,False,False),critical=True)
        b=b.add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH if role=="server" else ExtendedKeyUsageOID.CLIENT_AUTH]),critical=False)
        if role=="server":b=b.add_extension(x509.SubjectAlternativeName([x509.DNSName(TLS_NAME)]),critical=False)
        cert=b.sign(ca,None)
        out[role]={"cert":_write_private(root,role+".pem",cert.public_bytes(serialization.Encoding.PEM)),
                   "key":_write_private(root,role+".key",key.private_bytes(serialization.Encoding.PEM,serialization.PrivateFormat.PKCS8,serialization.NoEncryption())),
                   "pin":digest(cert.public_bytes(serialization.Encoding.DER))}
    return out

def contexts(certs,client="client"):
    server=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.minimum_version=ssl.TLSVersion.TLSv1_3;server.maximum_version=ssl.TLSVersion.TLSv1_3
    server.verify_mode=ssl.CERT_REQUIRED;server.load_verify_locations(cafile=certs["ca"])
    server.load_cert_chain(certs["server"]["cert"],certs["server"]["key"])
    ctx=ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.minimum_version=ssl.TLSVersion.TLSv1_3;ctx.maximum_version=ssl.TLSVersion.TLSv1_3
    ctx.load_verify_locations(cafile=certs["ca"])
    if client:ctx.load_cert_chain(certs[client]["cert"],certs[client]["key"])
    return server,ctx

class Server:
    """Single bounded loopback fixture server; errors never dispatch fallback."""
    def __init__(self,*,context,client_pin,scope,role,client_public,server_key,ledger,clock,handlers):
        self.context,self.client_pin,self.scope,self.role=context,sha(client_pin),sha(scope),token(role)
        if kid(client_public)==kid(server_key.public_key()):raise ValueError("separate RPC keys")
        self.client_public,self.server_key,self.ledger,self.clock=client_public,server_key,ledger,clock
        self.handlers={token(k):v for k,v in handlers.items()}
        if not self.handlers or not all(callable(v) for v in self.handlers.values()):raise ValueError("RPC dispatch")
        self.socket=socket.socket(socket.AF_INET,socket.SOCK_STREAM);self.socket.bind(("127.0.0.1",0));self.socket.listen(8);self.socket.settimeout(.1)
        self.address=self.socket.getsockname();self.stop=threading.Event();self.errors=[]
        self.thread=threading.Thread(target=self.run,daemon=True)
    def __enter__(self):self.thread.start();return self
    def __exit__(self,*_):
        self.stop.set();self.socket.close();self.thread.join(7)
        if self.thread.is_alive():raise RuntimeError("RPC fixture shutdown")
    def run(self):
        while not self.stop.is_set():
            try:conn,_=self.socket.accept()
            except TimeoutError:continue
            except OSError:return
            try:
                with conn:
                    deadline=time.monotonic()+WINDOW;conn.settimeout(WINDOW)
                    with self.context.wrap_socket(conn,server_side=True) as peer:
                        if digest(peer.getpeercert(binary_form=True))!=self.client_pin:raise ValueError("RPC client certificate pin")
                        raw,payload=read_frame(peer,deadline)
                        now=inttime(self.clock());body=check_request(raw,payload,scope=self.scope,role=self.role,public=self.client_public,now=now)
                        if body["operation"] not in self.handlers:raise ValueError("RPC operation denied")
                        self.ledger.accept(body,now)
                        result=bounded(self.handlers[body["operation"]](payload,body,now))
                        send_frame(peer,response_for(raw,body,result,self.server_key,self.clock()),result,deadline)
            except Exception as exc:
                if len(self.errors)<32:self.errors.append(type(exc).__name__)

class Client:
    def __init__(self,*,context,address,server_pin,scope,role,private,server_public,clock):
        if address[0]!="127.0.0.1":raise ValueError("loopback fixture only")
        if kid(private.public_key())==kid(server_public):raise ValueError("separate RPC keys")
        self.context,self.address,self.server_pin=context,address,sha(server_pin)
        self.scope,self.role,self.private,self.server_public,self.clock=sha(scope),token(role),private,server_public,clock
    def call(self,operation,payload,*,request_nonce=None,issued_at=None):
        now=self.clock();raw=header_for(scope=self.scope,role=self.role,operation=operation,request_nonce=request_nonce or nonce(),
            issued_at=now if issued_at is None else issued_at,payload=payload,private=self.private)
        body=check_request(raw,payload,scope=self.scope,role=self.role,public=self.private.public_key(),now=now)
        deadline=time.monotonic()+WINDOW
        with socket.create_connection(self.address,timeout=WINDOW) as conn:
            remain=deadline-time.monotonic()
            if remain<=0:raise TimeoutError('RPC connect deadline')
            conn.settimeout(remain)
            with self.context.wrap_socket(conn,server_hostname=TLS_NAME) as peer:
                if digest(peer.getpeercert(binary_form=True))!=self.server_pin:raise ValueError("RPC server certificate pin")
                send_frame(peer,raw,payload,deadline)
                response,result=read_frame(peer,deadline)
        return check_response(response,result,raw,body,self.server_public,self.clock())

def auth_handlers(authority):
    """Existing native authority, never a generic signing or filesystem RPC."""
    def latest(payload,body,now):
        p=strict_json(payload)
        if canonical(p)!=payload or not isinstance(p,dict) or set(p)!={"nonce","now"} or p["now"]!=body["issued_at"]:raise ValueError("native latest request")
        return authority.latest(p["nonce"],now)
    def advance(payload,body,now):
        p=strict_json(payload)
        if canonical(p)!=payload or not isinstance(p,dict) or set(p)!={"expected","state","now"} or p["now"]!=body["issued_at"] or p["now"]!=now:raise ValueError("native advance clock")
        return authority.advance(p["expected"],p["state"],now)
    return {"latest":latest,"advance":advance}

class RemoteAuth:
    def __init__(self,client):self.client=client
    def latest(self,challenge,now):return self.client.call("latest",canonical({"nonce":challenge,"now":now}),issued_at=now)
    def advance(self,expected,state,now):return self.client.call("advance",canonical({"expected":expected,"state":state,"now":now}),issued_at=now)

def witness_handlers(witness):
    def latest(payload,body,now):
        p=strict_json(payload)
        if canonical(p)!=payload or not isinstance(p,dict) or set(p)!={"nonce","now"} or p["now"]!=body["issued_at"]:raise ValueError("native witness latest")
        return witness.latest(p["nonce"],now)
    def advance(payload,body,now):
        if len(payload)<=64:raise ValueError("native witness candidate")
        expected=payload[:64].decode("ascii");sha(expected)
        if body["issued_at"]!=now:raise ValueError("witness advance clock")
        return witness.advance(payload[64:],expected=expected,now=now)
    return {"latest":latest,"advance":advance}

class RemoteWitness:
    def __init__(self,client):self.client=client
    def latest(self,challenge,now):return self.client.call("latest",canonical({"nonce":challenge,"now":now}),issued_at=now)
    def advance(self,raw,*,expected,now):return self.client.call("advance",sha(expected).encode("ascii")+raw,issued_at=now)
