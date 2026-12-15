"""Phase 10 isolated synthetic two-authenticator recovery journal.

No service, enrollment route, production adapter, real credentials or provider
I/O. Local separate databases and distinct keys model independent custody;
the caller must retain each newly acknowledged anchor pin outside both stores.
"""
from contextlib import closing, contextmanager
from copy import deepcopy
import os
from pathlib import Path
import re
import secrets
import sqlite3
import stat
from fido2 import cbor
from fido2.webauthn import AttestedCredentialData, UserVerificationRequirement
from access_jwt import AccessJWTVerifier
from phase7_webauthn import OwnerCeremony
from phase7_witness import kid, signed, verify
from private_spool import canonical, digest, sha, ZERO

GRANT=b"vault-phase10-owner-grant-v1\x00"
EVENT=b"vault-phase10-authority-event-v1\x00"
ANCHOR=b"vault-phase10-independent-anchor-v1\x00"
ROLES=("primary","backup")
MAX_RECORDS=128
MODE="SYNTHETIC_ONLY"

def require(ok,reason):
    if not ok:raise ValueError(reason)

def integer(x,lo,hi):
    require(type(x) is int and lo<=x<=hi,"integer boundary")
    return x

def keys(obj,expected):
    require(type(obj) is dict and set(obj)==set(expected.split()),"exact schema")

def unhex(s,limit):
    require(type(s) is str and 0<len(s)<=2*limit and len(s)%2==0 and re.fullmatch(r"[0-9a-f]+",s) is not None,"hex boundary")
    return bytes.fromhex(s)

def scope_for(verifier,epoch,admin,recovery,authority,anchor):
    require(type(verifier) is AccessJWTVerifier and type(epoch) is str and re.fullmatch(r"[A-Za-z0-9_-]{24,64}",epoch) is not None,"synthetic scope")
    fingerprints=[kid(k) for k in (admin,recovery,authority,anchor)]
    require(len(set(fingerprints))==4,"distinct custody keys")
    a=verifier.adapter
    return digest(canonical({"version":1,"mode":MODE,"epoch":epoch,"rp":"vault.example.test","issuer":a.issuer,"audience":a.audience,"owner":a.owner,"email":a.email,"gateway":a.gateway_issuer,"policy":a.policy_digest,"keys":fingerprints}))

def grant(private,scope,action,prior,detail,now,ttl=60):
    return signed(GRANT,{"version":1,"mode":MODE,"scope":sha(scope),"action":action,"prior":sha(prior),"detail":detail,"issued_at":now,"expires_at":now+ttl},private)

def safe_root(path,others):
    p=Path(path)
    require(p.is_absolute() and p.resolve(strict=True)==p,"canonical private root")
    s=p.lstat()
    require(stat.S_ISDIR(s.st_mode) and s.st_uid==os.geteuid() and stat.S_IMODE(s.st_mode)==0o700,"private root mode/owner")
    for x in others:
        q=Path(x).resolve(strict=True)
        require(p!=q and not p.is_relative_to(q) and not q.is_relative_to(p),"root overlap")
    return p

class Store:
    def __init__(self,root,scope,create):
        self.root=root;self.path=root/"phase10.sqlite"
        s=root.lstat();self.identity=(s.st_dev,s.st_ino)
        if create:
            require(not list(root.iterdir()),"explicit empty journal")
            fd=os.open(self.path,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600);os.close(fd)
            with closing(sqlite3.connect(self.path)) as db, db:
                db.execute("PRAGMA synchronous=FULL")
                db.executescript("CREATE TABLE config(scope TEXT NOT NULL); CREATE TABLE records(seq INTEGER PRIMARY KEY,receipt BLOB NOT NULL,anchor BLOB NOT NULL);")
                db.execute("INSERT INTO config VALUES(?)",(scope,))
            fd=os.open(root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
            try:os.fsync(fd)
            finally:os.close(fd)
        s=self.path.lstat();self.db_identity=(s.st_dev,s.st_ino);self.scope=scope
    @contextmanager
    def connect(self):
        s=self.root.lstat()
        require((s.st_dev,s.st_ino)==self.identity and stat.S_ISDIR(s.st_mode) and s.st_uid==os.geteuid() and stat.S_IMODE(s.st_mode)==0o700,"journal root replaced")
        s=self.path.lstat()
        require((s.st_dev,s.st_ino)==self.db_identity and stat.S_ISREG(s.st_mode) and s.st_uid==os.geteuid() and stat.S_IMODE(s.st_mode)==0o600 and s.st_nlink==1,"journal object boundary")
        db=sqlite3.connect(self.path.as_uri()+"?mode=rw",uri=True,isolation_level=None,timeout=2)
        try:
            db.execute("PRAGMA journal_mode=DELETE");db.execute("PRAGMA synchronous=FULL")
            require(db.execute("SELECT scope FROM config").fetchall()==[(self.scope,)],"journal scope")
            yield db
        finally:db.close()
    @staticmethod
    def rows(db):
        rows=db.execute("SELECT seq,receipt,anchor FROM records ORDER BY seq LIMIT ?",(MAX_RECORDS+1,)).fetchall()
        require(len(rows)<=MAX_RECORDS,"journal capacity")
        return rows

class RecoveryJournal:
    def __init__(self,local,anchor,*,forbidden_roots,verifier,epoch,admin,recovery,authority,anchor_key,expected,bootstrap=None,restore=None,boundary=None):
        require(len(forbidden_roots)>=2 and not (bootstrap is not None and restore is not None),"explicit fixture operation")
        self.verifier=verifier;self.admin=admin;self.recovery=recovery
        self.authority=authority;self.anchor_key=anchor_key
        self.scope=scope_for(verifier,epoch,admin,recovery,authority.public_key(),anchor_key.public_key())
        self.local_root=safe_root(local,[anchor,*forbidden_roots])
        self.anchor_root=safe_root(anchor,[local,*forbidden_roots])
        self.last_pin=None
        if bootstrap is not None:
            require(expected==ZERO,"genesis pin")
            event={"type":"BOOTSTRAP","grants":self.encode_grants(bootstrap)}
            self.apply(None,event,ZERO,self.now())
            require(not list(self.local_root.iterdir()) and not list(self.anchor_root.iterdir()),"both roots must be empty")
            self.local=Store(self.local_root,self.scope,True);self.anchor=Store(self.anchor_root,self.scope,True)
            self.change(expected,lambda s,n,p:event,boundary=boundary)
        elif restore is not None:
            self.anchor=Store(self.anchor_root,self.scope,False)
            require(not list(self.local_root.iterdir()),"restore to fresh scratch only")
            event={"type":"RECOVER","destination":digest(str(self.local_root).encode()),"grants":self.encode_grants(restore)}
            with self.anchor.connect() as ad:
                ad.execute("BEGIN IMMEDIATE");rows=self.anchor.rows(ad);s,p=self.audit(rows)
                require(s is not None and p==sha(expected),"independently retained pin mismatch")
                self.apply(s,event,p,self.now())
                self.local=Store(self.local_root,self.scope,True)
                with self.local.connect() as ld:
                    ld.execute("BEGIN IMMEDIATE")
                    ld.executemany("INSERT INTO records VALUES(?,?,?)",rows);ld.execute("COMMIT")
                ad.execute("COMMIT")
            self.change(expected,lambda s,n,p:event,boundary=boundary)
        else:
            self.local=Store(self.local_root,self.scope,False);self.anchor=Store(self.anchor_root,self.scope,False)
            self.snapshot(expected)
            self.last_pin=expected
    def now(self):
        return integer(self.verifier.clock(),0,2**53-1)
    @staticmethod
    def encode_grants(grants):
        require(type(grants) in (tuple,list) and 1<=len(grants)<=2 and all(type(x) is bytes and 1<=len(x)<=4096 for x in grants),"grant envelope bounds")
        return [x.hex() for x in grants]
    def grants(self,raw,action,prior,now,detail=None,dual=True):
        require(type(raw) is list and len(raw)==(2 if dual else 1),"required independent grant signatures")
        bodies=[verify(GRANT,unhex(x,4096),k) for x,k in zip(raw,(self.admin,self.recovery))]
        b=bodies[0]
        require(all(x==b for x in bodies),"grant agreement")
        keys(b,"version mode scope action prior detail issued_at expires_at")
        require(type(b["version"]) is int and b["version"]==1 and b["mode"]==MODE and b["scope"]==self.scope and b["action"]==action and b["prior"]==prior,"grant binding")
        start=integer(b["issued_at"],0,now);end=integer(b["expires_at"],now+1,2**53-1)
        require(0<end-start<=60 and (detail is None or detail==b["detail"]),"grant expiry/detail")
        return b
    def credential(self,raw):
        c=AttestedCredentialData(unhex(raw,1024))
        OwnerCeremony(self.verifier,c,clock=self.verifier.clock)
        return c
    def device(self,raw):
        c=self.credential(raw)
        return {"credential":raw,"id":digest(c.credential_id),"key":digest(cbor.encode(dict(c.public_key))),"counter":0,"revoked":False}
    def unused(self,s,d):
        require(d["id"] not in s["ids"] and d["key"] not in s["keys"],"credential identity/key reuse")
    def options(self,raw,challenge):
        c=OwnerCeremony(self.verifier,self.credential(raw),clock=self.verifier.clock)
        o,st=c.server.authenticate_begin([c.credential],user_verification=UserVerificationRequirement.REQUIRED,challenge=unhex(challenge,32))
        return c,o,st
    def assertion(self,device,challenge,response):
        c,_,st=self.options(device["credential"],challenge)
        return c.verify_assertion(st,response,device["counter"])
    def apply(self,previous,e,prior,now):
        integer(now,0,2**53-1)
        require(type(e) is dict and type(e.get("type")) is str,"event schema")
        kind=e["type"]
        if previous is None:
            keys(e,"type grants");require(kind=="BOOTSTRAP" and prior==ZERO,"explicit genesis")
            detail=self.grants(e["grants"],kind,prior,now)["detail"];keys(detail,"primary backup")
            devices={r:self.device(detail[r]) for r in ROLES}
            ids=[devices[r]["id"] for r in ROLES];ks=[devices[r]["key"] for r in ROLES]
            require(len(set(ids))==len(set(ks))==2,"distinct authenticators")
            return {"devices":devices,"ids":sorted(ids),"keys":sorted(ks),"revision":1,"highwater":now,"pending":None}
        s=deepcopy(previous)
        require(now>=s["highwater"],"clock rollback");s["highwater"]=now
        p=s["pending"]
        if kind in ("BEGIN_AUTH","BEGIN_REPLACE"):
            require(p is None or p["expires"]<=now,"one outstanding challenge")
            common="type handle token intent expires role challenge"
            keys(e,common if kind=="BEGIN_AUTH" else common+" target candidate candidate_challenge grants")
            for x in ("handle","token","intent","challenge"):sha(e[x])
            integer(e["expires"],now+1,now+60)
            require(e["role"] in ROLES and not s["devices"][e["role"]]["revoked"],"active authenticator required")
            if kind=="BEGIN_REPLACE":
                require(e["target"] in ROLES and e["target"]!=e["role"],"surviving authenticator required")
                sha(e["candidate_challenge"]);require(e["candidate_challenge"]!=e["challenge"],"separate challenges")
                d=self.device(e["candidate"]);self.unused(s,d)
                b=self.grants(e["grants"],"REPLACE",prior,now,{"role":e["target"],"credential":e["candidate"]})
                require(e["expires"]<=b["expires_at"],"replacement grant deadline")
            s["pending"]=e
        elif kind in ("AUTH","REPLACE","DENY"):
            require(p is not None and p["handle"]==e.get("handle"),"unknown or consumed challenge")
            if kind=="DENY":
                keys(e,"type handle");s["pending"]=None;return s
            keys(e,"type handle token intent response" if kind=="AUTH" else "type handle token intent response candidate_response")
            require(now<p["expires"] and e["token"]==p["token"] and e["intent"]==p["intent"],"challenge expiry or binding")
            require((kind=="AUTH" and p["type"]=="BEGIN_AUTH") or (kind=="REPLACE" and p["type"]=="BEGIN_REPLACE"),"ceremony mismatch")
            role=p["role"];d=s["devices"][role];require(not d["revoked"],"revoked authenticator")
            d["counter"]=self.assertion(d,p["challenge"],e["response"])
            if kind=="REPLACE":
                target=p["target"];candidate=self.device(p["candidate"]);self.unused(s,candidate)
                candidate["counter"]=self.assertion(candidate,p["candidate_challenge"],e["candidate_response"])
                s["devices"][target]=candidate;s["ids"].append(candidate["id"]);s["keys"].append(candidate["key"])
                s["ids"].sort();s["keys"].sort();s["revision"]+=1
            s["pending"]=None
        elif kind=="REVOKE":
            keys(e,"type role grants");require(e["role"] in (*ROLES,"ALL"),"revocation role")
            self.grants(e["grants"],kind,prior,now,{"role":e["role"]},dual=False)
            targets=ROLES if e["role"]=="ALL" else (e["role"],)
            require(any(not s["devices"][r]["revoked"] for r in targets),"already revoked")
            for r in targets:s["devices"][r]["revoked"]=True
            s["pending"]=None;s["revision"]+=1
        elif kind=="RECOVER":
            keys(e,"type destination grants");sha(e["destination"])
            self.grants(e["grants"],kind,prior,now,{"destination":e["destination"]})
            s["pending"]=None;s["revision"]+=1
        else:raise ValueError("unknown transition")
        return s
    def audit(self,rows):
        s=None;p=ZERO
        for i,(seq,raw,anchor) in enumerate(rows,1):
            require(seq==i,"journal sequence gap")
            b=verify(EVENT,raw,self.authority.public_key())
            keys(b,"version scope seq previous at event")
            require(type(b["version"]) is int and b["version"]==1 and b["scope"]==self.scope and type(b["seq"]) is int and b["seq"]==i and b["previous"]==p,"authority chain")
            a=verify(ANCHOR,anchor,self.anchor_key.public_key())
            require(a=={"version":1,"scope":self.scope,"seq":i,"previous":p,"receipt":digest(raw),"at":b["at"]} and type(a["version"]) is int and type(a["seq"]) is int and type(a["at"]) is int,"independent anchor chain")
            s=self.apply(s,b["event"],p,b["at"]);p=digest(anchor)
        return s,p
    def compare(self,ld,ad,pin):
        local=self.local.rows(ld);remote=self.anchor.rows(ad)
        s,p=self.audit(remote)
        require(local==remote and p==sha(pin),"local/anchor/external pin disagreement")
        return s,p,len(remote)
    def snapshot(self,pin):
        with self.local.connect() as ld,self.anchor.connect() as ad:
            ld.execute("BEGIN IMMEDIATE");ad.execute("BEGIN IMMEDIATE")
            s,p,_=self.compare(ld,ad,pin)
            require(s is not None and self.now()>=s["highwater"],"missing state or clock rollback")
            return deepcopy(s)
    def change(self,pin,build,after_anchor=None,*,boundary=None):
        # Fixed lock order. Anchor commits first; crash/divergence fails closed.
        with self.local.connect() as ld,self.anchor.connect() as ad:
            ld.execute("BEGIN IMMEDIATE");ad.execute("BEGIN IMMEDIATE")
            s,p,n=self.compare(ld,ad,pin);now=self.now()
            require(n<MAX_RECORDS and (s is None or now>=s["highwater"]),"capacity or clock rollback")
            e=build(s,now,p);candidate=self.apply(s,e,p,now)
            raw=signed(EVENT,{"version":1,"scope":self.scope,"seq":n+1,"previous":p,"at":now,"event":e},self.authority)
            ar=signed(ANCHOR,{"version":1,"scope":self.scope,"seq":n+1,"previous":p,"receipt":digest(raw),"at":now},self.anchor_key)
            verify(EVENT,raw,self.authority.public_key());verify(ANCHOR,ar,self.anchor_key.public_key())
            row=(n+1,raw,ar);newpin=digest(ar)
            ad.execute("INSERT INTO records VALUES(?,?,?)",row)
            # Synthetic qualification hooks only: no production caller or service.
            if boundary is not None:boundary("before_anchor_commit",ar)
            ad.execute("COMMIT")
            if after_anchor is not None:after_anchor(newpin)
            if boundary is not None:boundary("after_anchor_commit",ar)
            ld.execute("INSERT INTO records VALUES(?,?,?)",row);ld.execute("COMMIT")
            if boundary is not None:boundary("after_local_commit",ar)
        self.snapshot(newpin);self.last_pin=newpin
        return candidate,newpin,e["type"]
    def begin(self,pin,headers,role,intent,*,target=None,candidate=None,grants=None):
        token=self.verifier.verify(headers);sha(intent)
        def build(s,now,p):
            require(s is not None and role in ROLES and now<token.expires_at,"owner token or role")
            e={"type":"BEGIN_AUTH","handle":secrets.token_hex(32),"token":token.token_sha256,"intent":intent,"expires":min(now+60,token.expires_at),"role":role,"challenge":secrets.token_hex(32)}
            if target is not None:
                require(candidate is not None and grants is not None,"replacement ceremony inputs")
                raw=bytes(candidate).hex();g=self.encode_grants(grants)
                b=self.grants(g,"REPLACE",p,now,{"role":target,"credential":raw})
                e.update(type="BEGIN_REPLACE",target=target,candidate=raw,candidate_challenge=secrets.token_hex(32),grants=g,expires=min(e["expires"],b["expires_at"]))
            else:require(candidate is None and grants is None,"unexpected replacement input")
            return e
        s,newpin,_=self.change(pin,build);p=s["pending"]
        _,opts,_=self.options(s["devices"][role]["credential"],p["challenge"])
        second=None
        if p["type"]=="BEGIN_REPLACE":_,second,_=self.options(p["candidate"],p["candidate_challenge"])
        return newpin,p["handle"],opts,second
    def finish(self,pin,headers,handle,intent,response,candidate_response=None,*,after_anchor=None,boundary=None):
        sha(handle)
        def build(s,now,pin):
            p=s["pending"]
            require(p is not None and p["handle"]==handle,"unknown or consumed challenge")
            try:
                t=self.verifier.verify(headers);sha(intent)
                kind="AUTH" if p["type"]=="BEGIN_AUTH" else "REPLACE"
                require(now<t.expires_at,"expired gateway token")
                e={"type":kind,"handle":handle,"token":t.token_sha256,"intent":intent,"response":response}
                if kind=="REPLACE":e["candidate_response"]=candidate_response
                else:require(candidate_response is None,"unexpected second proof")
                require(len(canonical(e))<=5500,"bounded assertion record")
                self.apply(s,e,pin,now)
                return e
            except (ValueError,TypeError,KeyError,OverflowError):
                return {"type":"DENY","handle":handle}
        s,newpin,kind=self.change(pin,build,after_anchor,boundary=boundary)
        return {"mode":MODE,"accepted":kind!="DENY","kind":kind,"pin":newpin,"revision":s["revision"]}
    def revoke(self,pin,role,authorization,*,boundary=None):
        s,newpin,_=self.change(pin,lambda s,n,p:{"type":"REVOKE","role":role,"grants":self.encode_grants([authorization])},boundary=boundary)
        return newpin
