"""Third-domain public receipt projection and guarded authority callbacks.

Synthetic only. The projector validates native signed receipts and publishes
only digests/monotonic metadata. It is a trusted distinct signer, NOT proof
against compromise of the projector. All-domain rollback requires an external
owner-held current pin. No automatic repair or catch-up is permitted.
"""
from contextlib import contextmanager
import os
from pathlib import Path
import sqlite3
import stat
from dataclasses import asdict
from private_spool import canonical,digest,strict_json,sha
from phase7_auth_anchor import receipt,AuthGuard,LATEST as AUTH_LATEST
from phase7_witness import signed,verify,kid,nonce,inttime,check_latest,public_bytes
from signed_archive import ZERO

PROJECTION=b"vault-third-floor-projection-v1\x00"
REQUEST=b"vault-third-floor-request-v1\x00"
RESPONSE=b"vault-third-floor-response-v1\x00"
WINDOW=5
LIMITS={"requests":10000,"writes":40000,"reads":1000000,"history_bytes":64*1024*1024,"nonces":1024}

def integer(x,lo=0,hi=2**53-1):
    if type(x) is not int or not lo<=x<=hi:raise ValueError("floor integer")
    return x

class NativeProjection:
    def __init__(self,*,role,scope,projector_public,owner_public=None,auth_public=None,trust=None):
        if role not in ("auth","intelligence"):raise ValueError("projection role")
        self.role,self.scope,self.projector_public=role,sha(scope),projector_public
        self.owner,self.auth,self.trust=owner_public,auth_public,trust
        keys=[kid(projector_public)]
        if role=="auth":
            keys.extend([kid(owner_public),kid(auth_public)])
        else:
            if digest(canonical(["intelligence",trust.vault,trust.epoch]))!=scope:raise ValueError("intelligence scope")
            keys.extend([kid(trust.owner),*(kid(k) for _,k,_ in trust.keys)])
        if len(keys)!=len(set(keys)):raise ValueError("independent projection signer")
        self.native_keys=set(keys)
    def body(self,raw):
        if self.role=="auth":
            r=receipt(raw,self.auth,self.scope,self.owner);s=r["state"]
            seq,prev,at=r["sequence"],r["previous"],r["committed_at"]
            metadata={k:s[k] for k in ("counter","revision","revoked","highwater")}
        else:
            a,r=self.trust.receipt(raw);s=asdict(a)
            seq,prev,at=a.sequence,r["previous_receipt"],r["committed_at"]
            metadata={k:None for k in ("counter","revision","revoked","highwater")}
        return {"version":1,"scope":self.scope,"role":self.role,"sequence":seq,"previous":prev,
                "receipt_sha256":digest(raw),"state_sha256":digest(canonical(s)),"committed_at":at,
                "projector":kid(self.projector_public),**metadata}
    def sign(self,raw,private):
        if kid(private.public_key())!=kid(self.projector_public):raise ValueError("projection signing key")
        return signed(PROJECTION,self.body(raw),private)
    def verify(self,raw):
        b=verify(PROJECTION,raw,self.projector_public)
        if set(b)!={"version","scope","role","sequence","previous","receipt_sha256","state_sha256","counter","revision","revoked","highwater","committed_at","projector"} or type(b["version"]) is not int or b["version"]!=1 or b["scope"]!=self.scope or b["role"]!=self.role or b["projector"]!=kid(self.projector_public):raise ValueError("projection binding")
        n=integer(b["sequence"],1);at=inttime(b["committed_at"])
        for k in ("previous","receipt_sha256","state_sha256"):sha(b[k])
        if (n==1)!=(b["previous"]==ZERO):raise ValueError("projection genesis")
        if self.role=="auth":
            integer(b["counter"],0,2**32-1);integer(b["revision"],1,2);integer(b["revoked"],0,1);integer(b["highwater"],0,at)
            if b["revision"]!=b["revoked"]+1 or (n==1 and any(b[k] for k in ("counter","revoked","highwater"))):raise ValueError("projection auth metadata")
        elif any(b[k] is not None for k in ("counter","revision","revoked","highwater")):raise ValueError("projection intelligence metadata")
        return b

def progression(old,new,*,consecutive=False):
    if new["sequence"]<old["sequence"] or new["committed_at"]<old["committed_at"]:raise ValueError("floor rollback")
    if new["sequence"]==old["sequence"]:
        if new!=old:raise ValueError("floor fork")
        return
    if consecutive and new["sequence"]!=old["sequence"]+1:raise ValueError("floor gap")
    if new["sequence"]==old["sequence"]+1 and new["previous"]!=old["receipt_sha256"]:raise ValueError("floor linkage")
    if new["role"]=="auth" and (any(new[k]<old[k] for k in ("counter","revision","revoked","highwater")) or (old["revoked"] and new["counter"]!=old["counter"])):raise ValueError("authentication rollback")

def config(projection,*,publisher,reader,floor,limits=None):
    keys=[kid(publisher),kid(reader),kid(floor)]
    if len(set(keys))!=3 or set(keys)&projection.native_keys:raise ValueError("independent floor keys")
    return {"scope":projection.scope,"role":projection.role,
        "projection_public":public_bytes(projection.projector_public).hex(),"publisher_public":public_bytes(publisher).hex(),
        "reader_public":public_bytes(reader).hex(),"floor_public":public_bytes(floor).hex(),"limits":dict(LIMITS if limits is None else limits)}

class FloorClient:
    def __init__(self,*,projection,cfg,private,floor_public,send,clock):
        if cfg["scope"]!=projection.scope or cfg["role"]!=projection.role or cfg["projection_public"]!=public_bytes(projection.projector_public).hex() or cfg["floor_public"]!=public_bytes(floor_public).hex():raise ValueError("floor config")
        self.projection,self.cfg,self.private,self.floor_public,self.send,self.clock=projection,cfg,private,floor_public,send,clock
        k=public_bytes(private.public_key()).hex()
        self.action="retain" if k==cfg["publisher_public"] else "latest" if k==cfg["reader_public"] else None
        if self.action is None:raise ValueError("floor client key")
        self.last_usage=None
    def request(self,candidate=None,*,challenge=None):
        if (self.action=="retain")!=(candidate is not None):raise ValueError("floor role denied")
        start=inttime(self.clock());challenge=nonce() if challenge is None else sha(challenge)
        b={"version":1,"scope":self.projection.scope,"role":self.projection.role,"action":self.action,
           "nonce":challenge,"issued_at":start,"projection":strict_json(candidate) if candidate is not None else None,
           "key_id":kid(self.private.public_key())}
        raw=signed(REQUEST,b,self.private)
        reply=self.send(raw)
        end=inttime(self.clock());r=verify(RESPONSE,reply,self.floor_public)
        expected={"version":1,"scope":b["scope"],"role":b["role"],"action":b["action"],"nonce":challenge,
                  "request_sha256":digest(raw),"key_id":kid(self.floor_public)}
        if set(r)!=set(expected)|{"projection","issued_at","usage"} or type(r["version"]) is not int or any(r[k]!=v for k,v in expected.items()) or not 0<=end-start<=WINDOW or not start<=inttime(r["issued_at"])<=end:raise ValueError("floor response binding")
        projected=canonical(r["projection"]);p=self.projection.verify(projected)
        if p["committed_at"]>r["issued_at"] or (candidate is not None and projected!=candidate):raise ValueError("floor readback mismatch")
        usage=r["usage"]
        if not isinstance(usage,dict) or set(usage)!={"day","requests","writes","reads","history_bytes"} or integer(usage["day"])!=r["issued_at"]//86400:raise ValueError("floor usage schema")
        for k in ("requests","writes","reads","history_bytes"):
            integer(usage[k],0,self.cfg["limits"][k])
        self.last_usage=usage
        return projected

class DurablePin:
    """Independent private read-side highwater; explicit pinned bootstrap only."""
    def __init__(self,path,projection,floor_public,*,initial=None,create=False):
        self.path=Path(path);self.projection=projection
        root=self.path.parent
        if not root.is_absolute() or root.resolve(strict=True)!=root or root.stat().st_uid!=os.geteuid() or stat.S_IMODE(root.stat().st_mode)!=0o700:raise ValueError("pin private directory")
        self.cfg=canonical({"scope":projection.scope,"role":projection.role,"projector":kid(projection.projector_public),"floor":kid(floor_public)})
        if create:
            projection.verify(initial)
            fd=os.open(self.path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600);os.close(fd)
            with self.connect(check=False) as db:
                db.executescript("CREATE TABLE pin(id INTEGER PRIMARY KEY CHECK(id=1), config BLOB NOT NULL, value BLOB NOT NULL);")
                db.execute("INSERT INTO pin VALUES(1,?,?)",(self.cfg,initial))
        elif initial is not None:raise ValueError("pin bootstrap only")
        with self.connect() as db:self.current(db)
        s=self.path.stat();self.identity=(s.st_dev,s.st_ino)
    @contextmanager
    def connect(self,check=True):
        s=self.path.lstat()
        if not stat.S_ISREG(s.st_mode) or stat.S_IMODE(s.st_mode)!=0o600 or s.st_nlink!=1 or s.st_uid!=os.geteuid() or getattr(self,"identity",(s.st_dev,s.st_ino))!=(s.st_dev,s.st_ino):raise ValueError("pin object boundary")
        db=sqlite3.connect(self.path.as_uri()+"?mode=rw",uri=True,isolation_level=None,timeout=2)
        try:
            db.execute("PRAGMA synchronous=FULL")
            if check and db.execute("SELECT config FROM pin WHERE id=1").fetchall()!=[(self.cfg,)]:raise ValueError("pin configuration")
            yield db
        finally:db.close()
    def current(self,db):
        r=db.execute("SELECT value FROM pin WHERE id=1").fetchall()
        if len(r)!=1:raise ValueError("missing pin")
        return self.projection.verify(r[0][0])
    def accept(self,raw):
        new=self.projection.verify(raw)
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE");old=self.current(db)
            progression(old,new)
            if new!=old:db.execute("UPDATE pin SET value=? WHERE id=1",(raw,))
            db.execute("COMMIT")
            if self.current(db)!=new:raise ValueError("pin readback")
        return new

class BoundFloor:
    def __init__(self,projection,reader,pin):
        if reader.action!="latest" or reader.projection is not projection or pin.projection is not projection:raise ValueError("bound floor configuration")
        self.projection,self.reader,self.pin=projection,reader,pin
    def require(self,native):
        signed_floor=self.reader.request()
        if self.projection.verify(signed_floor)!=self.projection.body(native):raise ValueError("independent floor disagreement")
        self.pin.accept(signed_floor)

class GuardedAuth:
    """The actual AuthGuard can consume these callbacks without code changes.

    Bootstrap an explicit genesis before use. No mutation if floor is already
    unavailable/disagreeing; a failure after a native commit denies all reads
    until an independently verified operator reconciliation.
    """
    def __init__(self,remote,bound,clock):
        if bound.projection.role!="auth":raise ValueError("auth floor role")
        self.remote,self.bound,self.clock=remote,bound,clock
    def latest(self,challenge,now):
        p=self.bound.projection
        raw=self.remote.latest(challenge,now);end=inttime(self.clock())
        b=verify(AUTH_LATEST,raw,p.auth)
        if set(b)!={"version","scope","nonce","issued_at","receipt","key_id"} or b["version"]!=1 or b["scope"]!=p.scope or b["nonce"]!=challenge or b["key_id"]!=kid(p.auth) or not 0<=end-now<=WINDOW or not now<=inttime(b["issued_at"])<=end:raise ValueError("native auth response")
        native=canonical(b["receipt"]);p.body(native)
        self.bound.require(native)
        if not 0<=self.clock()-now<=WINDOW:raise ValueError("combined auth deadline")
        return raw
    def advance(self,expected,state,now):
        raw=self.latest(nonce(),now);current=canonical(strict_json(raw)["body"]["receipt"])
        if digest(current)!=expected:raise ValueError("guarded auth CAS")
        result=self.remote.advance(expected,state,now)
        self.bound.require(result)
        if not 0<=self.clock()-now<=WINDOW:raise ValueError("combined auth deadline")
        return result
    def guard(self):
        p=self.bound.projection
        return AuthGuard(scope=p.scope,owner_public=p.owner,public=p.auth,latest=self.latest,advance=self.advance,clock=self.clock)

class GuardedWitness:
    def __init__(self,remote,bound,clock):
        if bound.projection.role!="intelligence":raise ValueError("intelligence floor role")
        self.remote,self.bound,self.clock=remote,bound,clock
    def latest(self,challenge,now):
        raw=self.remote.latest(challenge,now)
        native,_=check_latest(self.bound.projection.trust,"witness",raw,challenge,self.clock())
        self.bound.require(native)
        if not 0<=self.clock()-now<=WINDOW:raise ValueError("combined witness deadline")
        return raw


class PublishedAuth:
    """Trusted server-side publication coordinator, not a general signer.

    A lost publication leaves native authority ahead and guarded reads denied.
    Explicit operator reconciliation is outside this automatic write path.
    """
    def __init__(self,authority,bound,publisher,projector):
        import threading
        if bound.projection.role!="auth" or publisher.action!="retain" or publisher.projection is not bound.projection:
            raise ValueError("publication configuration")
        if kid(projector.public_key())!=kid(bound.projection.projector_public):raise ValueError("publication signer")
        self.authority,self.bound,self.publisher,self.projector=authority,bound,publisher,projector
        self.lock=threading.Lock()
    def latest(self,challenge,now):
        with self.lock:
            raw=self.authority.latest(challenge,now)
            self.bound.require(canonical(strict_json(raw)["body"]["receipt"]))
            return raw
    def advance(self,expected,state,now):
        with self.lock:
            current=canonical(strict_json(self.authority.latest(nonce(),now))["body"]["receipt"])
            if digest(current)!=expected:raise ValueError("publication CAS")
            self.bound.require(current)
            result=self.authority.advance(expected,state,now)
            self.publisher.request(self.bound.projection.sign(result,self.projector))
            self.bound.require(result)
            return result

class PublishedWitness:
    def __init__(self,witness,bound,publisher,projector,clock):
        import threading
        if bound.projection.role!="intelligence" or publisher.action!="retain" or publisher.projection is not bound.projection:
            raise ValueError("publication configuration")
        if kid(projector.public_key())!=kid(bound.projection.projector_public):raise ValueError("publication signer")
        self.witness,self.bound,self.publisher,self.projector,self.clock=witness,bound,publisher,projector,clock
        self.lock=threading.Lock()
    def latest(self,challenge,now):
        with self.lock:
            raw=self.witness.latest(challenge,now)
            native,_=check_latest(self.bound.projection.trust,"witness",raw,challenge,self.clock())
            self.bound.require(native)
            return raw
    def advance(self,raw,*,expected,now):
        with self.lock:
            challenge=nonce()
            latest=self.witness.latest(challenge,now)
            current,_=check_latest(self.bound.projection.trust,"witness",latest,challenge,self.clock())
            if digest(current)!=expected:raise ValueError("publication CAS")
            self.bound.require(current)
            result=self.witness.advance(raw,expected=expected,now=now)
            self.publisher.request(self.bound.projection.sign(result,self.projector))
            self.bound.require(result)
            return result
