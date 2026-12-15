"""Offline independent authentication checkpoint authority, synthetic only.

Separate local durable history and signing key model a separate failure
domain. The authority and its pinned trust root must not roll back with the
Vault. This does not protect a compromised application, authority or both
stores restored together. No actual external host or transport is installed.
"""
from contextlib import contextmanager
import os
from pathlib import Path
import re
import sqlite3
import stat
from private_spool import canonical,digest,strict_json,sha
from phase7_witness import signed,verify,kid,public_bytes,nonce,inttime
from signed_archive import ZERO
from phase7_retention import Retention,setup,MAX_SEQUENCE,HOT_ROWS

RECEIPT=b"vault-auth-checkpoint-v1\x00"
LATEST=b"vault-auth-checkpoint-latest-v1\x00"
REVOKE=b"vault-phase7-credential-revoke-v1\x00"
HEX=re.compile(r"[0-9a-f]{64}")
MAX_HISTORY=MAX_SEQUENCE

def integer(x,lo,hi):
    if type(x) is not int or not lo<=x<=hi:raise ValueError("authentication integer")
    return x

def validate_state(state,scope,owner_public):
    if not isinstance(state,dict) or set(state)!={"scope","counter","revision","revoked","highwater","grant","pending"} or state["scope"]!=scope:
        raise ValueError("authentication checkpoint scope")
    integer(state["counter"],0,2**32-1)
    rev=integer(state["revision"],1,2);revoked=integer(state["revoked"],0,1)
    high=integer(state["highwater"],0,2**53-1)
    if (rev,revoked) not in ((1,0),(2,1)):raise ValueError("credential revision")
    if revoked:
        g=state["grant"]
        if not isinstance(g,str) or len(g)>4096 or len(g)%2 or not re.fullmatch(r"[0-9a-f]+",g):raise ValueError("revocation grant encoding")
        body=verify(REVOKE,bytes.fromhex(g),owner_public)
        if set(body)!={"version","action","scope","expected_revision","issued_at"} or type(body["version"]) is not int or body["version"]!=1 or body["action"]!="REVOKE" or body["scope"]!=scope or type(body["expected_revision"]) is not int or body["expected_revision"]!=1:
            raise ValueError("revocation grant scope")
        integer(body["issued_at"],0,high)
    elif state["grant"] is not None:raise ValueError("unexpected revocation")
    pending=state["pending"]
    if not isinstance(pending,list) or len(pending)>8 or (revoked and pending):raise ValueError("pending challenge bounds")
    handles=[]
    for r in pending:
        if not isinstance(r,dict) or set(r)!={"handle","token","intent","challenge","expires","revision"}:
            raise ValueError("pending challenge schema")
        for f in ("handle","token","intent","challenge"):sha(r[f])
        if type(r["revision"]) is not int or r["revision"]!=rev:raise ValueError("pending revision")
        integer(r["expires"],high+1,high+60)
        handles.append(r["handle"])
    if handles!=sorted(set(handles)):raise ValueError("noncanonical challenge order")
    return state

def receipt(raw,public,scope,owner_public):
    b=verify(RECEIPT,raw,public)
    if set(b)!={"version","scope","sequence","previous","state","committed_at","key_id"} or type(b["version"]) is not int or b["version"]!=1 or b["scope"]!=scope or b["key_id"]!=kid(public):
        raise ValueError("authentication checkpoint receipt")
    seq=integer(b["sequence"],1,MAX_HISTORY);sha(b["previous"])
    if (seq==1)!=(b["previous"]==ZERO):raise ValueError("checkpoint genesis")
    at=inttime(b["committed_at"])
    validate_state(b["state"],scope,owner_public)
    if b["state"]["highwater"]>at:raise ValueError("checkpoint time")
    return b

def transition(old,new):
    if old is None:
        if new["counter"]!=0 or new["revision"]!=1 or new["revoked"] or new["highwater"] or new["grant"] is not None or new["pending"]:
            raise ValueError("invalid authentication genesis")
        return
    if any(new[k]<old[k] for k in ("counter","revision","revoked","highwater")):
        raise ValueError("authentication state rollback")
    if old["revoked"] and (new["grant"]!=old["grant"] or new["counter"]!=old["counter"]):
        raise ValueError("revoked state immutable")
    previous={r["handle"]:r for r in old["pending"]}
    for r in new["pending"]:
        if r["handle"] in previous and r!=previous[r["handle"]]:
            raise ValueError("pending challenge changed")

class AuthAuthority:
    """Trusted independent fixture. Explicit bootstrap; no general signer."""
    def __init__(self,root,*,forbidden_roots,scope,owner_public,private,create=False,hot_rows=HOT_ROWS):
        self.root=Path(root)
        if not self.root.is_absolute() or self.root.resolve(strict=True)!=self.root:raise ValueError("authority canonical root")
        bounds=tuple(Path(x).resolve(strict=True) for x in forbidden_roots)
        if len(bounds)<3 or any(self.root==x or self.root.is_relative_to(x) or x.is_relative_to(self.root) for x in bounds):
            raise ValueError("authority path overlap")
        s=self.root.lstat()
        if not stat.S_ISDIR(s.st_mode) or s.st_uid!=os.geteuid() or stat.S_IMODE(s.st_mode)!=0o700:raise ValueError("authority directory boundary")
        self.identity=(s.st_dev,s.st_ino)
        self.scope,self.owner_public,self.private=sha(scope),owner_public,private
        self.public=private.public_key()
        if kid(self.public)==kid(owner_public):raise ValueError("independent authority key")
        self.config=canonical({"scope":scope,"signer":kid(self.public),"owner":kid(owner_public),"hot_rows":hot_rows})
        self.retention=Retention(scope=scope,role="auth",key_for=lambda _:self.public,
                                 validate=self.validate_row,bundles=False,hot_rows=hot_rows)
        self.path=self.root/"auth-history.sqlite";self.db_identity=None
        if create is True:
            if list(self.root.iterdir()):raise ValueError("explicit empty authority bootstrap")
            fd=os.open(self.path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600);os.close(fd)
            with self.connection(check=False) as db:
                db.executescript("CREATE TABLE config(value BLOB NOT NULL); CREATE TABLE records(seq INTEGER PRIMARY KEY,receipt BLOB NOT NULL); CREATE TABLE issued(handle TEXT PRIMARY KEY);")
                setup(db)
                db.execute("INSERT INTO config VALUES(?)",(self.config,))
            self.sync()
        elif create is not False:raise ValueError("explicit bootstrap required")
        with self.connection() as db:
            db.execute("BEGIN")
            self._audit(db)
        s=self.path.lstat();self.db_identity=(s.st_dev,s.st_ino)
    def sync(self):
        d=os.open(self.root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        try:os.fsync(d)
        finally:os.close(d)
    @contextmanager
    def connection(self,check=True):
        s=self.root.lstat()
        if (s.st_dev,s.st_ino)!=self.identity or not stat.S_ISDIR(s.st_mode) or s.st_uid!=os.geteuid() or stat.S_IMODE(s.st_mode)!=0o700:raise ValueError("authority directory replaced")
        s=self.path.lstat()
        if not stat.S_ISREG(s.st_mode) or s.st_uid!=os.geteuid() or stat.S_IMODE(s.st_mode)!=0o600 or s.st_nlink!=1 or (self.db_identity is not None and (s.st_dev,s.st_ino)!=self.db_identity):
            raise ValueError("authority object boundary")
        db=sqlite3.connect(self.path.as_uri()+"?mode=rw",uri=True,timeout=2,isolation_level=None)
        try:
            db.execute("PRAGMA journal_mode=DELETE");db.execute("PRAGMA synchronous=FULL")
            if check and db.execute("SELECT value FROM config").fetchall()!=[(self.config,)]:raise ValueError("authority configuration mismatch")
            yield db
        finally:db.close()
    def validate_row(self,row,previous):
        seq,raw,bundle=row
        b=receipt(raw,self.public,self.scope,self.owner_public)
        if bundle is not None or b["sequence"]!=seq or b["previous"]!=previous:
            raise ValueError("authentication archive linkage")
    def _audit(self,db):
        # Rebuild the exact issued-handle index in temporary SQLite storage.
        # No unbounded Python set of all previously consumed challenges.
        db.execute("CREATE TEMP TABLE audit_issued(handle TEXT PRIMARY KEY)")
        old=None
        def visit(row):
            nonlocal old
            b=receipt(row[1],self.public,self.scope,self.owner_public)
            current=b["state"]
            transition(old["state"] if old else None,current)
            if old and b["committed_at"]<old["committed_at"]:raise ValueError("authentication archive clock rollback")
            previous={r["handle"] for r in old["state"]["pending"]} if old else set()
            for r in current["pending"]:
                if r["handle"] not in previous:
                    try:db.execute("INSERT INTO audit_issued VALUES(?)",(r["handle"],))
                    except sqlite3.IntegrityError as exc:raise ValueError("archived challenge reused") from exc
            old=b
        try:
            result=self.retention.audit(db,visit=visit)
            if (db.execute("SELECT handle FROM audit_issued EXCEPT SELECT handle FROM issued LIMIT 1").fetchone()
                    or db.execute("SELECT handle FROM issued EXCEPT SELECT handle FROM audit_issued LIMIT 1").fetchone()):
                raise ValueError("issued challenge index mismatch")
            result["issued"]=db.execute("SELECT count(*) FROM issued").fetchone()[0]
            return result
        finally:db.execute("DROP TABLE audit_issued")
    def audit(self):
        with self.connection() as db:
            db.execute("BEGIN")
            return self._audit(db)
    def historical(self,number):
        with self.connection() as db:
            db.execute("BEGIN")
            return self.retention.historical(db,number)[1]
    def last(self,db):
        row=db.execute("SELECT seq,receipt FROM records ORDER BY seq DESC LIMIT 1").fetchone()
        if row:
            b=receipt(row[1],self.public,self.scope,self.owner_public)
            if b["sequence"]!=row[0]:raise ValueError("authority sequence mismatch")
            return row[1],b
        return None,None
    def advance(self,expected,state,now,*,before_archive_delete=None,before_commit=None,after_commit=None):
        sha(expected);inttime(now);validate_state(state,self.scope,self.owner_public)
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            self.retention.check_hot(db)
            old_raw,old=self.last(db)
            if expected!=(digest(old_raw) if old else ZERO):raise ValueError("authentication authority CAS")
            seq=old["sequence"]+1 if old else 1
            if seq>MAX_HISTORY or (old and now<old["committed_at"]) or state["highwater"]>now:
                raise ValueError("authentication authority capacity or time")
            transition(old["state"] if old else None,state)
            previous={r["handle"] for r in old["state"]["pending"]} if old else set()
            for r in state["pending"]:
                if r["handle"] not in previous:
                    # A handle consumed at any earlier sequence cannot reappear.
                    try:db.execute("INSERT INTO issued VALUES(?)",(r["handle"],))
                    except sqlite3.IntegrityError as exc:raise ValueError("consumed challenge rollback") from exc
            raw=signed(RECEIPT,{"version":1,"scope":self.scope,"sequence":seq,"previous":expected,
                "state":state,"committed_at":now,"key_id":kid(self.public)},self.private)
            receipt(raw,self.public,self.scope,self.owner_public)
            db.execute("INSERT INTO records VALUES(?,?)",(seq,raw))
            self.retention.rotate(db,self.private,before_delete=before_archive_delete)
            if before_commit:before_commit()
            db.execute("COMMIT");self.sync()
            if after_commit:after_commit()
            if self.last(db)[0]!=raw:raise ValueError("authority readback")
            return raw
    def latest(self,challenge,now):
        sha(challenge);inttime(now)
        with self.connection() as db:
            db.execute("BEGIN")
            self.retention.check_hot(db)
            raw,b=self.last(db)
        if raw is None or now<b["committed_at"]:raise ValueError("authority not initialized or clock rollback")
        return signed(LATEST,{"version":1,"scope":self.scope,"nonce":challenge,
            "issued_at":now,"receipt":strict_json(raw),"key_id":kid(self.public)},self.private)

class AuthGuard:
    """Reader/client gets only public keys and trusted synthetic callbacks."""
    def __init__(self,*,scope,owner_public,public,latest,advance,clock):
        self.scope,self.owner_public,self.public=sha(scope),owner_public,public
        if kid(owner_public)==kid(public) or not all(callable(x) for x in (latest,advance,clock)):raise ValueError("independent auth guard")
        self.fetch,self.send,self.clock=latest,advance,clock
    def receipt(self,raw):return receipt(raw,self.public,self.scope,self.owner_public)
    def latest(self):
        challenge=nonce();start=inttime(self.clock())
        raw=self.fetch(challenge,start);end=inttime(self.clock())
        b=verify(LATEST,raw,self.public)
        if set(b)!={"version","scope","nonce","issued_at","receipt","key_id"} or type(b["version"]) is not int or b["version"]!=1 or b["scope"]!=self.scope or b["nonce"]!=challenge or b["key_id"]!=kid(self.public) or not 0<=end-start<=5 or not 0<=end-inttime(b["issued_at"])<=5:
            raise ValueError("authentication checkpoint nonce/deadline")
        r=canonical(b["receipt"]);rb=self.receipt(r)
        if rb["committed_at"]>b["issued_at"]:raise ValueError("authentication checkpoint future")
        return r
    def advance(self,prior,state):
        expected=digest(prior) if prior is not None else ZERO
        now=inttime(self.clock())
        raw=self.send(expected,state,now);b=self.receipt(raw)
        old=self.receipt(prior) if prior is not None else None
        if b["sequence"]!=(old["sequence"]+1 if old else 1) or b["previous"]!=expected or b["state"]!=state or b["committed_at"]!=now:
            raise ValueError("authentication checkpoint response mismatch")
        if self.latest()!=raw:raise ValueError("authentication checkpoint readback")
        return raw
