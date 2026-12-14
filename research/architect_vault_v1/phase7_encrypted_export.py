"""Portable encrypted logical authority exports. Synthetic offline only.

A separately retained catalog digest and exact source tip are required for
recovery. No authority private key, network service, deployment or automatic
trust reset. Reconstruct a private scratch database, never replace live state.
"""
from contextlib import contextmanager
import os
from pathlib import Path
import re
import secrets
import sqlite3
import stat
import struct
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.exceptions import InvalidTag
from private_spool import canonical,digest,strict_json,sha
from signed_archive import ZERO,verify_candidate,verify_current
from phase6_archive import require_phase6
from phase7_witness import signed,verify,kid,public_bytes,_chain
from phase7_auth_anchor import receipt,transition
from phase7_retention import Retention,setup,row_bytes,unpack,MAX_SEGMENT,MAX_SEQUENCE
from phase7_capacity import StoragePolicy,evaluate,measure_available

CATALOG=b"vault-encrypted-retention-catalog-v1\x00"
PART=b"vault-encrypted-retention-part-v1\x00"
MAX_PART=MAX_SEGMENT+131072
MAX_PARTS=100000
CAT_NAME="catalog.json"
PACK_MAGIC=b"VRE1"

class PublicAudit:
    """Verify native authority records with pinned public keys only."""
    def __init__(self,*,role,scope,hot_rows,owner=None,auth_public=None,trust=None,writer=None,floor_public=None):
        self.role,self.scope,self.hot_rows=role,sha(scope),hot_rows
        self.owner,self.auth_public,self.trust,self.writer=owner,auth_public,trust,writer
        if role=="auth":
            public_bytes(owner);public_bytes(auth_public)
            self.native_keys={kid(owner),kid(auth_public)}
            key_for=lambda _:auth_public
        elif role in ("witness","floor"):
            if digest(canonical([role,trust.vault,trust.epoch]))!=scope:raise ValueError("public audit scope")
            if role=="witness":public_bytes(writer)
            else:public_bytes(floor_public)
            self.native_keys={kid(trust.owner),*(kid(k) for _,k,_ in trust.keys)}
            self.native_keys.add(kid(writer if role=="witness" else floor_public))
            key_for=trust.key_for if role=="witness" else lambda _:floor_public
        else:raise ValueError("audit role")
        self.retention=Retention(scope=scope,role=role,key_for=key_for,validate=self.validate,bundles=role=="witness",hot_rows=hot_rows)
    def validate(self,row,prev):
        n,r,b=row
        if self.role=="auth":
            rb=receipt(r,self.auth_public,self.scope,self.owner)
            if b is not None or rb["sequence"]!=n or rb["previous"]!=prev:raise ValueError("auth native linkage")
        else:
            a,rb=self.trust.receipt(r)
            if a.sequence!=n or rb["previous_receipt"]!=prev:raise ValueError("intelligence native linkage")
            if self.role=="witness":
                verify_current(b,self.writer,a);require_phase6(b)
            elif b is not None:raise ValueError("floor bundle forbidden")
    def audit(self,db,*,rebuild=False):
        old=prior=prior_anchor=prior_gen=None
        if self.role=="auth":db.execute("CREATE TEMP TABLE replayed(handle TEXT PRIMARY KEY)")
        def visit(row):
            nonlocal old,prior,prior_anchor,prior_gen
            if self.role=="auth":
                rb=receipt(row[1],self.auth_public,self.scope,self.owner)
                current=rb["state"];transition(old["state"] if old else None,current)
                if old and rb["committed_at"]<old["committed_at"]:raise ValueError("auth time rollback")
                previous={x["handle"] for x in old["state"]["pending"]} if old else set()
                for x in current["pending"]:
                    if x["handle"] not in previous:
                        try:db.execute("INSERT INTO replayed VALUES(?)",(x["handle"],))
                        except sqlite3.IntegrityError as exc:raise ValueError("consumed challenge resurrected") from exc
                old=rb
            else:
                a,_=_chain(self.trust,row[1],prior)
                if self.role=="witness":
                    verify_candidate(row[2],self.writer,epoch=self.trust.epoch,previous=prior_anchor)
                    require_phase6(row[2],previous=prior_gen,transition=True)
                    prior_gen=verify_current(row[2],self.writer,a)
                prior,prior_anchor=row[1],a
        try:
            result=self.retention.audit(db,visit=visit)
            if self.role=="auth":
                if rebuild:db.execute("INSERT INTO issued SELECT handle FROM replayed")
                if db.execute("SELECT handle FROM replayed EXCEPT SELECT handle FROM issued LIMIT 1").fetchone() or db.execute("SELECT handle FROM issued EXCEPT SELECT handle FROM replayed LIMIT 1").fetchone():
                    raise ValueError("issued index mismatch")
                result["issued"]=db.execute("SELECT count(*) FROM issued").fetchone()[0]
            if result["sequence"]<1:raise ValueError("empty history")
            return result
        finally:
            if self.role=="auth":db.execute("DROP TABLE replayed")

class PrivateDir:
    """Trusted parent hierarchy; dirfd-scoped no-follow exclusive objects."""
    def __init__(self,path,forbidden):
        p=Path(path)
        if not p.is_absolute() or p.resolve(strict=True)!=p:raise ValueError("private canonical directory")
        roots=[Path(x).resolve(strict=True) for x in forbidden]
        if not roots or any(p==x or p.is_relative_to(x) or x.is_relative_to(p) for x in roots):raise ValueError("directory overlap")
        self.path=p
    @contextmanager
    def open(self,*,empty=False):
        d=os.open(self.path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        try:
            s=os.fstat(d)
            if s.st_uid!=os.geteuid() or stat.S_IMODE(s.st_mode)!=0o700:raise ValueError("private directory mode")
            if empty and os.listdir(d):raise ValueError("destination not empty")
            yield d
        finally:os.close(d)
    @staticmethod
    def read(d,name,limit):
        fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=d)
        try:
            s=os.fstat(fd)
            if not stat.S_ISREG(s.st_mode) or s.st_uid!=os.geteuid() or stat.S_IMODE(s.st_mode)!=0o600 or s.st_nlink!=1 or not 1<=s.st_size<=limit:raise ValueError("archive file boundary")
            with os.fdopen(fd,"rb",closefd=False) as f:raw=f.read(limit+1)
            if len(raw)!=s.st_size:raise ValueError("archive file size")
            return raw
        finally:os.close(fd)
    @classmethod
    def write(cls,d,name,raw):
        fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=d)
        try:
            with os.fdopen(fd,"wb",closefd=False) as f:f.write(raw);f.flush();os.fsync(fd)
        finally:os.close(fd)
        os.fsync(d)
        if cls.read(d,name,len(raw))!=raw:raise ValueError("export readback")

def _key(key):
    if not isinstance(key,bytes) or len(key)!=32:raise ValueError("separate AES-256 key required")
    return AESGCM(key)

def _aad(scope,role,export_id,index,previous):
    return PART+canonical({"scope":scope,"role":role,"export_id":export_id,"index":index,"previous":previous})

def _name(i):return f"part-{i:08d}.bin"

def storage_gate(path,policy,*,used,parts,planned):
    result=evaluate(policy=policy,available=measure_available(path),archive_bytes=used,parts=parts,planned_bytes=planned)
    if result['status']=='HOLD':raise ValueError('storage HOLD: '+','.join(result['reasons']))
    return result

def export_history(db,audit,*,directory,forbidden,key,export_signer,expected_sequence,expected_tip,policy=StoragePolicy()):
    """Caller holds a stable source read transaction; no history changes."""
    if not db.in_transaction:raise ValueError("stable snapshot transaction required")
    if type(expected_sequence) is not int or not 1<=expected_sequence<=MAX_SEQUENCE:raise ValueError("external sequence required")
    sha(expected_tip)
    if kid(export_signer.public_key()) in audit.native_keys:raise ValueError("independent export signer required")
    result=audit.audit(db)
    if (result["sequence"],result["tip_sha256"])!=(expected_sequence,expected_tip):raise ValueError("external source tip mismatch")
    crypto=_key(key);export_id=secrets.token_hex(32)
    dpath=PrivateDir(directory,forbidden)
    with dpath.open(empty=True) as d:
        index=0;previous=ZERO;total=0
        def put(plain):
            nonlocal index,previous,total
            index+=1
            if index>MAX_PARTS or not 1<=len(plain)<=MAX_PART:raise ValueError("export part capacity")
            # 96-bit random nonce under dedicated export encryption key.
            nonce=secrets.token_bytes(12)
            raw=PACK_MAGIC+nonce+crypto.encrypt(nonce,plain,_aad(audit.scope,audit.role,export_id,index,previous))
            storage_gate(dpath.path,policy,used=total,parts=index,planned=len(raw))
            PrivateDir.write(d,_name(index),raw)
            previous=digest(raw);total+=len(raw)
        for idx,first,last,m,payload in db.execute("SELECT idx,first_seq,last_seq,manifest,payload FROM retention_segments ORDER BY idx"):
            put(b"S"+struct.pack(">I",len(m))+m+payload)
        hot=0
        for row in db.execute(audit.retention._select()+" ORDER BY seq"):
            put(b"H"+row_bytes(row));hot+=1
        body={"version":1,"scope":audit.scope,"role":audit.role,"hot_rows":audit.hot_rows,"export_id":export_id,
              "report":result,"parts":index,"hot":hot,"last_part":previous,"cipher_bytes":total,"signer":kid(export_signer.public_key())}
        catalog=signed(CATALOG,body,export_signer)
        storage_gate(dpath.path,policy,used=total,parts=index,planned=len(catalog))
        PrivateDir.write(d,CAT_NAME,catalog)
        return {"catalog_sha256":digest(catalog),"sequence":expected_sequence,"tip_sha256":expected_tip,"cipher_bytes":total,"parts":index}

def restore_history(audit,*,directory,destination,forbidden,key,export_public,expected_catalog,expected_sequence,expected_tip,policy=StoragePolicy()):
    """Verify externally pinned catalog and source tip, reconstruct scratch only.

    The returned scratch DB has no authority configuration or private keys.
    Caller cannot activate it as an authority. Failure leaves an unapproved
    scratch directory; no completion marker exists until full verification.
    """
    sha(expected_catalog);sha(expected_tip)
    if kid(export_public) in audit.native_keys:raise ValueError("independent export signer required")
    if type(expected_sequence) is not int or not 1<=expected_sequence<=MAX_SEQUENCE:raise ValueError("external sequence required")
    crypto=_key(key)
    src=PrivateDir(directory,forbidden);dst=PrivateDir(destination,[*forbidden,src.path])
    with src.open() as d,dst.open(empty=True) as out:
        cat=PrivateDir.read(d,CAT_NAME,8192)
        if digest(cat)!=expected_catalog:raise ValueError("external catalog pin mismatch")
        b=verify(CATALOG,cat,export_public)
        if set(b)!={"version","scope","role","hot_rows","export_id","report","parts","hot","last_part","cipher_bytes","signer"} or type(b["version"]) is not int or b["version"]!=1 or b["scope"]!=audit.scope or b["role"]!=audit.role or b["hot_rows"]!=audit.hot_rows or b["signer"]!=kid(export_public):raise ValueError("catalog scope")
        sha(b["export_id"]);sha(b["last_part"])
        report=b["report"]
        if not isinstance(report,dict) or set(report)!=( {"segments","sequence","tip_sha256","archive_head_sha256","issued"} if audit.role=="auth" else {"segments","sequence","tip_sha256","archive_head_sha256"}):raise ValueError("catalog report schema")
        if (report["sequence"],report["tip_sha256"])!=(expected_sequence,expected_tip):raise ValueError("external tip mismatch")
        if any(type(b[k]) is not int for k in ("parts","hot","cipher_bytes")) or type(report["segments"]) is not int or report["segments"]<0 or not 1<=b["parts"]<=MAX_PARTS or not 1<=b["hot"]<=audit.hot_rows or report["segments"]+b["hot"]!=b["parts"] or not 0<b["cipher_bytes"]<=b["parts"]*(MAX_PART+32):raise ValueError("catalog capacity")
        if len(os.listdir(d))!=b["parts"]+1:raise ValueError("archive file count")
        storage_gate(dst.path,policy,used=0,parts=b["parts"],planned=b["cipher_bytes"])
        fd=os.open("recovered.sqlite",os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=out);os.close(fd)
        path=dst.path/"recovered.sqlite"
        db=sqlite3.connect(path.as_uri()+"?mode=rw",uri=True,isolation_level=None)
        try:
            db.execute("PRAGMA synchronous=FULL");db.execute("PRAGMA journal_mode=DELETE")
            db.executescript("CREATE TABLE records(seq INTEGER PRIMARY KEY,receipt BLOB NOT NULL,bundle BLOB); CREATE TABLE issued(handle TEXT PRIMARY KEY);")
            setup(db);db.execute("BEGIN IMMEDIATE")
            previous=ZERO;total=0;head=ZERO
            for i in range(1,b["parts"]+1):
                raw=PrivateDir.read(d,_name(i),MAX_PART+32)
                if not raw.startswith(PACK_MAGIC) or len(raw)<33:raise ValueError("part envelope")
                try:plain=crypto.decrypt(raw[4:16],raw[16:],_aad(audit.scope,audit.role,b["export_id"],i,previous))
                except InvalidTag as exc:raise ValueError("archive authentication denied") from exc
                previous=digest(raw);total+=len(raw)
                # Check available space before inserting each decrypted part.
                storage_gate(dst.path,policy,used=path.stat().st_size,parts=b["parts"],planned=2*len(plain)+65536)
                if i<=report["segments"]:
                    if not plain.startswith(b"S") or len(plain)<6:raise ValueError("segment framing")
                    n=struct.unpack_from(">I",plain,1)[0]
                    if not 1<=n<=4096 or 5+n>=len(plain):raise ValueError("segment manifest length")
                    m,payload=plain[5:5+n],plain[5+n:]
                    v=audit.retention._verify_manifest(m)
                    if v["index"]!=i:raise ValueError("segment order")
                    db.execute("INSERT INTO retention_segments VALUES(?,?,?,?,?)",(i,v["first"],v["last"],m,payload));head=digest(m)
                else:
                    if not plain.startswith(b"H"):raise ValueError("hot framing")
                    rows=unpack(plain[1:])
                    if len(rows)!=1:raise ValueError("hot part count")
                    db.execute("INSERT INTO records VALUES(?,?,?)",rows[0])
            if previous!=b["last_part"] or total!=b["cipher_bytes"]:raise ValueError("cipher chain mismatch")
            db.execute("UPDATE retention_head SET idx=?,manifest_sha256=? WHERE id=1",(report["segments"],head))
            if audit.audit(db,rebuild=True)!=report:raise ValueError("reconstructed history mismatch")
            storage_gate(dst.path,policy,used=path.stat().st_size,parts=b["parts"],planned=65536)
            db.execute("COMMIT")
            db.execute("BEGIN")
            if audit.audit(db)!=report:raise ValueError("restored readback mismatch")
            db.execute("COMMIT")
        finally:db.close()
        os.fsync(out)
        PrivateDir.write(out,"VERIFIED.json",canonical({"mode":"SYNTHETIC_SCRATCH_ONLY","catalog_sha256":expected_catalog,"report":report}))
        return report
