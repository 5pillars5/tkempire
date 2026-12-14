"""Offline witness and independently retained floor. Synthetic fixtures only.

Separate durable databases and signing identities model two failure domains.
No socket, network service, provisioning, real keys or host isolation. Both
domains rolling back together, compromised trust roots, and compromised UI
remain outside the guarantees. A lagging floor denies current reads.
"""
from contextlib import contextmanager
from dataclasses import asdict
import datetime as dt
import os
from pathlib import Path
import re
import secrets
import sqlite3
import stat
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey,Ed25519PublicKey
from cryptography.hazmat.primitives import serialization
from cryptography.exceptions import InvalidSignature
from private_spool import canonical,digest,strict_json,sha,timestamp
from signed_archive import anchor_from,verify_candidate,verify_current,epoch_ok,ZERO,decrypt_backup
from phase6_archive import require_phase6
from phase7_retention import Retention,setup,MAX_SEQUENCE,HOT_ROWS

RECEIPT=b"vault-witness-receipt-v1\x00"
LATEST=b"vault-witness-latest-v1\x00"
ROTATE=b"vault-witness-rotate-v1\x00"
MAX_HISTORY=MAX_SEQUENCE
MAX_MESSAGE=8192

def public_bytes(key):
    if not isinstance(key,Ed25519PublicKey):raise ValueError("Ed25519 public key required")
    return key.public_bytes(serialization.Encoding.Raw,serialization.PublicFormat.Raw)

def kid(key):return digest(public_bytes(key))
def nonce():return secrets.token_hex(32)
def text_id(x):
    if not isinstance(x,str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,80}",x):
        raise ValueError("invalid vault identity")
    return x

def signed(domain,body,key):
    return canonical({"body":body,"signature":key.sign(domain+canonical(body)).hex()})

def envelope(raw):
    if not isinstance(raw,bytes) or not 1<=len(raw)<=MAX_MESSAGE:raise ValueError("message bounds")
    e=strict_json(raw)
    if not isinstance(e,dict) or set(e)!={"body","signature"} or canonical(e)!=raw or not isinstance(e["body"],dict) or not isinstance(e["signature"],str) or not re.fullmatch(r"[0-9a-f]{128}",e["signature"]):
        raise ValueError("message schema")
    return e

def verify(domain,raw,key):
    e=envelope(raw)
    try:key.verify(bytes.fromhex(e["signature"]),domain+canonical(e["body"]))
    except InvalidSignature as exc:raise ValueError("signature denied") from exc
    return e["body"]

def inttime(t):
    if type(t) is not int or not 0<=t<=2**53-1:raise ValueError("time")
    return t

class Trust:
    """Owner-pinned immutable policy. Rotation is an explicit out-of-band action.

    The reader/floor must independently obtain the latest policy; restoring
    their trust configuration together is not addressed by this fixture.
    """
    def __init__(self,vault,epoch,owner,initial,transitions=()):
        self.vault,self.epoch=text_id(vault),epoch_ok(epoch)
        self.owner=owner
        public_bytes(owner);public_bytes(initial)
        if len(transitions)>32:raise ValueError("rotation capacity")
        self.keys=[(1,initial,None)]
        self.grants=[]
        for grant,previous in transitions:self._extend(grant,previous)
    def key_for(self,sequence):
        if type(sequence) is not int or sequence<1:raise ValueError("sequence")
        return next(key for start,key,_ in reversed(self.keys) if start<=sequence)
    def receipt(self,raw):
        e=envelope(raw);b=e["body"]
        if set(b)!={"version","vault","epoch","anchor","previous_receipt","key_id","committed_at"} or type(b["version"]) is not int or b["version"]!=1 or b["vault"]!=self.vault or b["epoch"]!=self.epoch:
            raise ValueError("receipt scope")
        a=anchor_from(b["anchor"])
        if a.epoch!=self.epoch:raise ValueError("receipt epoch")
        sha(b["previous_receipt"]);inttime(b["committed_at"])
        if (a.sequence==1)!=(b["previous_receipt"]==ZERO):raise ValueError("receipt genesis")
        key=self.key_for(a.sequence)
        if b["key_id"]!=kid(key):raise ValueError("retired or unknown key")
        verify(RECEIPT,raw,key)
        for start,_,boundary in self.keys:
            if start==a.sequence and boundary is not None and b["previous_receipt"]!=boundary:
                raise ValueError("rotation boundary mismatch")
        return a,b
    def _extend(self,grant,previous):
        a,b=self.receipt(previous)
        g=verify(ROTATE,grant,self.owner)
        if set(g)!={"version","vault","epoch","after_sequence","after_receipt","old_key_id","new_public","new_key_id"} or g["version"]!=1 or g["vault"]!=self.vault or g["epoch"]!=self.epoch:
            raise ValueError("rotation scope")
        if type(g["after_sequence"]) is not int or g["after_sequence"]!=a.sequence or g["after_receipt"]!=digest(previous) or g["old_key_id"]!=b["key_id"] or a.sequence<self.keys[-1][0]:
            raise ValueError("rotation must bind current boundary")
        if not isinstance(g["new_public"],str) or not re.fullmatch(r"[0-9a-f]{64}",g["new_public"]):raise ValueError("new key")
        new=Ed25519PublicKey.from_public_bytes(bytes.fromhex(g["new_public"]))
        if g["new_key_id"]!=kid(new) or kid(new) in {kid(k) for _,k,_ in self.keys}:raise ValueError("key reuse")
        self.keys.append((a.sequence+1,new,digest(previous)))
        self.grants.append((grant,previous))
    def rotate(self,grant,previous):
        return Trust(self.vault,self.epoch,self.owner,self.keys[0][1],tuple(self.grants)+((grant,previous),))

def rotation(owner,trust,previous,new):
    a,b=trust.receipt(previous)
    return signed(ROTATE,{"version":1,"vault":trust.vault,"epoch":trust.epoch,
        "after_sequence":a.sequence,"after_receipt":digest(previous),"old_key_id":b["key_id"],
        "new_public":public_bytes(new).hex(),"new_key_id":kid(new)},owner)

class History:
    """Private local SQLite history fixture, one DB per simulated authority.

    Explicit creation only in an empty 0700 directory. No implicit reset.
    Trusted parent hierarchy and SQLite filesystem semantics are assumptions.
    Separate host provisioning and sidecar/backup ACL review remain gates.
    """
    def __init__(self,root,*,role,vault,epoch,create=False,hot_rows=HOT_ROWS):
        root=Path(root)
        if not root.is_absolute() or root.resolve(strict=True)!=root or role not in ("witness","floor"):
            raise ValueError("private canonical history path")
        s=root.stat()
        if s.st_uid!=os.geteuid() or stat.S_IMODE(s.st_mode)!=0o700:raise ValueError("private directory required")
        self.root=root;self.path=root/"history.sqlite";self.identity=(s.st_dev,s.st_ino)
        self.scope=(role,text_id(vault),epoch_ok(epoch))
        self.hot_rows=hot_rows
        if type(hot_rows) is not int or not 2<=hot_rows<=128:raise ValueError("history rotation policy")
        if create:
            if list(root.iterdir()):raise ValueError("explicit empty bootstrap required")
            fd=os.open(self.path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600);os.close(fd)
            with self.connection(check_scope=False) as db:
                db.executescript("CREATE TABLE scope(role TEXT,vault TEXT,epoch TEXT); CREATE TABLE records(seq INTEGER PRIMARY KEY,receipt BLOB NOT NULL,bundle BLOB);")
                setup(db)
                db.execute("CREATE TABLE retention_policy(hot_rows INTEGER NOT NULL)")
                db.execute("INSERT INTO retention_policy VALUES(?)",(hot_rows,))
                db.execute("INSERT INTO scope VALUES(?,?,?)",self.scope)
            self._sync_dir()
        else:
            with self.connection():pass
    def _sync_dir(self):
        fd=os.open(self.root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        try:os.fsync(fd)
        finally:os.close(fd)
    def _check(self):
        s=self.root.lstat()
        if (s.st_dev,s.st_ino)!=self.identity or not stat.S_ISDIR(s.st_mode) or s.st_uid!=os.geteuid() or stat.S_IMODE(s.st_mode)!=0o700:raise ValueError("history directory changed")
        s=self.path.lstat()
        if not stat.S_ISREG(s.st_mode) or s.st_uid!=os.geteuid() or stat.S_IMODE(s.st_mode)!=0o600 or s.st_nlink!=1:raise ValueError("history object boundary")
    @contextmanager
    def connection(self,check_scope=True):
        self._check()
        db=sqlite3.connect(self.path.as_uri()+"?mode=rw",uri=True,timeout=2,isolation_level=None)
        try:
            db.execute("PRAGMA journal_mode=DELETE")
            db.execute("PRAGMA synchronous=FULL")
            if check_scope and (db.execute("SELECT * FROM scope").fetchall()!=[self.scope] or db.execute("SELECT hot_rows FROM retention_policy").fetchall()!=[(self.hot_rows,)]):raise ValueError("history scope or policy mismatch")
            yield db
        finally:db.close()
    @staticmethod
    def last(db):
        return db.execute("SELECT seq,receipt,bundle FROM records ORDER BY seq DESC LIMIT 1").fetchone()
    def latest(self):
        with self.connection() as db:return self.last(db)

def _chain(trust,raw,previous):
    a,b=trust.receipt(raw)
    if previous is None:
        if a.sequence!=1 or b["previous_receipt"]!=ZERO:raise ValueError("missing predecessor")
    else:
        old,ob=trust.receipt(previous)
        if a.sequence!=old.sequence+1 or b["previous_receipt"]!=digest(previous) or timestamp(a.generated_at)<=timestamp(old.generated_at) or b["committed_at"]<ob["committed_at"]:
            raise ValueError("receipt chain mismatch")
    return a,b

class RetainedHistory:
    def _retention(self,role):
        self.retention=Retention(scope=digest(canonical(list(self.history.scope))),role=role,
            key_for=self.trust.key_for if role=="witness" else lambda _:self.private.public_key(),
            validate=self._validate_row,bundles=role=="witness",hot_rows=self.history.hot_rows)
        self.audit()
    def _validate_row(self,row,previous):
        seq,raw,bundle=row
        a,b=self.trust.receipt(raw)
        if a.sequence!=seq or b["previous_receipt"]!=previous:raise ValueError("archive native receipt linkage")
        if self.history.scope[0]=="witness":
            if bundle is None:raise ValueError("archive bundle missing")
            verify_current(bundle,self.writer,a)
            require_phase6(bundle)
        elif bundle is not None:raise ValueError("floor bundle forbidden")
    def audit(self):
        with self.history.connection() as db:
            db.execute("BEGIN")
            prior=None;prior_anchor=None;prior_gen=None
            def visit(row):
                nonlocal prior,prior_anchor,prior_gen
                a,_=_chain(self.trust,row[1],prior)
                if self.history.scope[0]=="witness":
                    verify_candidate(row[2],self.writer,epoch=self.trust.epoch,previous=prior_anchor)
                    require_phase6(row[2],previous=prior_gen,transition=True)
                    prior_gen=verify_current(row[2],self.writer,a)
                prior,prior_anchor=row[1],a
            return self.retention.audit(db,visit=visit)
    def historical(self,number):
        with self.history.connection() as db:
            db.execute("BEGIN")
            return self.retention.historical(db,number)
    def _latest_row(self):
        with self.history.connection() as db:
            db.execute("BEGIN")
            self.retention.check_hot(db)
            return self.history.last(db)

class Witness(RetainedHistory):
    def __init__(self,history,trust,writer_public,private):
        if history.scope!=("witness",trust.vault,trust.epoch):raise ValueError("witness scope")
        public_bytes(writer_public)
        self.history,self.trust,self.writer,self.private=history,trust,writer_public,private
        self._retention("witness")
    def advance(self,raw,*,expected,now,before_archive_delete=None,before_commit=None,after_commit=None):
        """Writer authenticity from signed bundle, no general signing API."""
        inttime(now);sha(expected)
        with self.history.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            self.retention.check_hot(db)
            row=self.history.last(db)
            prior=None;old_gen=None
            if row:
                old,ob=self.trust.receipt(row[1])
                if row[0]!=old.sequence:raise ValueError("history sequence")
                old_gen=verify_current(row[2],self.writer,old)
                require_phase6(row[2])
                if digest(raw)==old.bundle_sha256 and expected==ob["previous_receipt"]:
                    if raw!=row[2]:raise ValueError("candidate mismatch")
                    db.execute("COMMIT");return row[1]
                prior=old
            previous_receipt=row[1] if row else None
            if expected!=(digest(previous_receipt) if row else ZERO):raise ValueError("witness CAS")
            a=verify_candidate(raw,self.writer,epoch=self.trust.epoch,previous=prior)
            require_phase6(raw,previous=old_gen,transition=True)
            if timestamp(a.generated_at).timestamp()>now:raise ValueError("future candidate")
            if a.sequence>MAX_HISTORY:raise ValueError("fixture history capacity")
            key=self.private.public_key()
            if kid(key)!=kid(self.trust.key_for(a.sequence)):raise ValueError("witness signing key not active")
            receipt=signed(RECEIPT,{"version":1,"vault":self.trust.vault,"epoch":self.trust.epoch,
                "anchor":asdict(a),"previous_receipt":expected,"key_id":kid(key),"committed_at":now},self.private)
            _chain(self.trust,receipt,previous_receipt)
            db.execute("INSERT INTO records VALUES(?,?,?)",(a.sequence,receipt,raw))
            self.retention.rotate(db,self.private,before_delete=before_archive_delete)
            if before_commit:before_commit()
            db.execute("COMMIT")
            self.history._sync_dir()
            if after_commit:after_commit()
            if self.history.last(db)!=(a.sequence,receipt,raw):raise ValueError("witness readback")
            return receipt
    def latest(self,challenge,now):
        row=self._latest_row()
        if row is None:raise ValueError("witness not initialized")
        a,_=self.trust.receipt(row[1])
        if row[0]!=a.sequence or kid(self.private.public_key())!=kid(self.trust.key_for(a.sequence)):
            raise ValueError("active witness key required")
        return latest_message(self.trust,"witness",row[1],challenge,now,self.private)

class Floor(RetainedHistory):
    """Separately retained receipt history, no evidence signing capability."""
    def __init__(self,history,trust,private):
        if history.scope!=("floor",trust.vault,trust.epoch):raise ValueError("floor scope")
        self.history,self.trust,self.private=history,trust,private
        self._retention("floor")
    def retain(self,receipt,*,before_archive_delete=None,before_commit=None,after_commit=None):
        with self.history.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            self.retention.check_hot(db)
            row=self.history.last(db)
            if row and row[1]==receipt:db.execute("COMMIT");return
            a,_=_chain(self.trust,receipt,row[1] if row else None)
            if a.sequence>MAX_HISTORY:raise ValueError("floor capacity")
            db.execute("INSERT INTO records VALUES(?,?,NULL)",(a.sequence,receipt))
            self.retention.rotate(db,self.private,before_delete=before_archive_delete)
            if before_commit:before_commit()
            db.execute("COMMIT");self.history._sync_dir()
            if after_commit:after_commit()
            if self.history.last(db)!=(a.sequence,receipt,None):raise ValueError("floor readback")
    def latest(self,challenge,now):
        row=self._latest_row()
        if not row:raise ValueError("floor empty")
        a,_=self.trust.receipt(row[1])
        if row[0]!=a.sequence:raise ValueError("floor sequence")
        return latest_message(self.trust,"floor",row[1],challenge,now,self.private)

def latest_message(trust,role,receipt,challenge,now,private):
    if not isinstance(challenge,str) or not re.fullmatch(r"[0-9a-f]{64}",challenge):raise ValueError("nonce")
    inttime(now)
    a,b=trust.receipt(receipt)
    if now<b["committed_at"]:raise ValueError("clock rollback")
    return signed(LATEST,{"version":1,"role":role,"vault":trust.vault,"epoch":trust.epoch,"nonce":challenge,
        "issued_at":now,"receipt":receipt.hex(),"key_id":kid(private.public_key())},private)

def check_latest(trust,role,raw,challenge,now,*,floor_public=None,max_age=5):
    e=envelope(raw);b=e["body"]
    if set(b)!={"version","role","vault","epoch","nonce","issued_at","receipt","key_id"} or b["version"]!=1 or b["role"]!=role or b["vault"]!=trust.vault or b["epoch"]!=trust.epoch or b["nonce"]!=challenge:
        raise ValueError("latest scope or nonce mismatch")
    if not 0<=inttime(now)-inttime(b["issued_at"])<=max_age:raise ValueError("stale response")
    if not isinstance(b["receipt"],str) or len(b["receipt"])>MAX_MESSAGE or not re.fullmatch(r"[0-9a-f]+",b["receipt"]):raise ValueError("receipt encoding")
    raw_receipt=bytes.fromhex(b["receipt"]);a,rb=trust.receipt(raw_receipt)
    key=trust.key_for(a.sequence) if role=="witness" else floor_public
    if b["issued_at"]<rb["committed_at"] or b["key_id"]!=kid(key):raise ValueError("latest key or time")
    verify(LATEST,raw,key)
    return raw_receipt,a

class Reader:
    """No cached fallback; request both independent latest answers each time."""
    def __init__(self,trust,writer_public,floor_public,clock):
        if kid(floor_public) in {kid(k) for _,k,_ in trust.keys} or kid(floor_public)==kid(writer_public):raise ValueError("independent floor key")
        self.trust,self.writer,self.floor,self.clock=trust,writer_public,floor_public,clock
        self.highwater=None
    def checkpoint(self,witness,floor):
        challenge=nonce();start=inttime(self.clock())
        w=witness(challenge,start)
        f=floor(challenge,start)
        end=inttime(self.clock())
        if not 0<=end-start<=5:raise ValueError("checkpoint deadline")
        wr,wa=check_latest(self.trust,"witness",w,challenge,end)
        fr,fa=check_latest(self.trust,"floor",f,challenge,end,floor_public=self.floor)
        if wr!=fr or wa!=fa:raise ValueError("independent floor disagreement")
        if self.highwater is not None:
            old,old_hash=self.highwater
            if wa.sequence<old or (wa.sequence==old and digest(wr)!=old_hash):raise ValueError("reader rollback")
        self.highwater=(wa.sequence,digest(wr))
        return wa
    def read(self,raw,witness,floor):
        a=self.checkpoint(witness,floor)
        gen=verify_current(raw,self.writer,a)
        require_phase6(raw)
        return gen
    def recover(self,encrypted,key,witness,floor):
        a=self.checkpoint(witness,floor)
        return decrypt_backup(encrypted,self.writer,a,key)
