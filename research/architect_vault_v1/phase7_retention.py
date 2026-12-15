"""Signed segmented retention for synthetic authority SQLite histories.

Atomic segment insertion, verified readback and hot-row deletion occur in
the caller's write transaction. Sequences never reset. This is local archive
rotation, not off-host backup or production encryption. Archives contain only
synthetic material. Disk use grows with retention; never silently prune.
"""
import re
import struct
import zlib
from cryptography.exceptions import InvalidSignature
from private_spool import canonical,digest,strict_json,sha
from signed_archive import ZERO,MAX_BUNDLE

MAX_SEQUENCE=2**53-1
MAX_RECEIPT=8192
MAX_SEGMENT=16*1024*1024
MAX_ROWS=128
HOT_ROWS=64
DOMAIN=b"vault-retention-segment-v1\x00"
HEADER=struct.Struct(">QII")
ABSENT=2**32-1
SCHEMA="""CREATE TABLE retention_segments(
 idx INTEGER PRIMARY KEY, first_seq INTEGER NOT NULL, last_seq INTEGER NOT NULL,
 manifest BLOB NOT NULL, payload BLOB NOT NULL);
 CREATE TABLE retention_head(id INTEGER PRIMARY KEY CHECK(id=1), idx INTEGER NOT NULL,
 manifest_sha256 TEXT NOT NULL);
 INSERT INTO retention_head VALUES(1,0,'""" + ZERO + """');"""

def setup(db):
    db.executescript(SCHEMA)

def seq(x,minimum=1):
    if type(x) is not int or not minimum<=x<=MAX_SEQUENCE:raise ValueError("retention sequence")
    return x

def row_bytes(row):
    n,r,b=row
    seq(n)
    if not isinstance(r,bytes) or not 1<=len(r)<=MAX_RECEIPT:raise ValueError("retention receipt bounds")
    if b is not None and (not isinstance(b,bytes) or not 1<=len(b)<=MAX_BUNDLE):raise ValueError("retention bundle bounds")
    return HEADER.pack(n,len(r),ABSENT if b is None else len(b))+r+(b or b"")

def unpack(raw):
    if not isinstance(raw,bytes) or not 1<=len(raw)<=MAX_SEGMENT:raise ValueError("retention payload bounds")
    rows=[];offset=0
    while offset<len(raw):
        if len(rows)>=MAX_ROWS or len(raw)-offset<HEADER.size:raise ValueError("retention framing")
        n,rlen,blen=HEADER.unpack_from(raw,offset);offset+=HEADER.size
        size=rlen+(0 if blen==ABSENT else blen)
        if not 1<=rlen<=MAX_RECEIPT or (blen!=ABSENT and not 1<=blen<=MAX_BUNDLE) or size>len(raw)-offset:raise ValueError("retention row framing")
        r=raw[offset:offset+rlen];offset+=rlen
        b=None if blen==ABSENT else raw[offset:offset+blen]
        if b is not None:offset+=blen
        row=(n,r,b);row_bytes(row);rows.append(row)
    return rows

def decompress(payload):
    if not isinstance(payload,bytes) or not 1<=len(payload)<=MAX_SEGMENT+65536:raise ValueError("archive compressed bounds")
    obj=zlib.decompressobj()
    raw=obj.decompress(payload,MAX_SEGMENT+1)
    if len(raw)>MAX_SEGMENT or not obj.eof or obj.unused_data or obj.unconsumed_tail:raise ValueError("archive decompression bounds")
    return raw

class Retention:
    """The owner-pinned key resolver is independent of stored manifests.

    validate(row, previous_receipt_sha256) verifies native receipt signature,
    scope, sequence and predecessor. Witness validation also verifies bundle
    signature and pinned source journal. The trusted authority database must
    not be rolled back with all its external checkpoints.
    """
    def __init__(self,*,scope,role,key_for,validate,bundles,hot_rows=HOT_ROWS):
        self.scope=sha(scope)
        if role not in ("auth","witness","floor") or type(hot_rows) is not int or not 2<=hot_rows<=MAX_ROWS:
            raise ValueError("retention policy")
        self.role,self.key_for,self.validate,self.bundles,self.hot_rows=role,key_for,validate,bundles,hot_rows
    def _verify_manifest(self,raw):
        if not isinstance(raw,bytes) or not 1<=len(raw)<=4096:raise ValueError("archive manifest bounds")
        e=strict_json(raw)
        if not isinstance(e,dict) or set(e)!={"body","signature"} or canonical(e)!=raw or not isinstance(e["signature"],str) or not re.fullmatch(r"[0-9a-f]{128}",e["signature"]):
            raise ValueError("archive manifest envelope")
        m=e["body"]
        if not isinstance(m,dict) or set(m)!={"version","scope","role","index","first","last","count","previous_manifest","previous_receipt","last_receipt","payload_sha256","raw_sha256","raw_bytes","signed_at_sequence","key_id"}:
            raise ValueError("archive manifest schema")
        if type(m["version"]) is not int or m["version"]!=1 or m["scope"]!=self.scope or m["role"]!=self.role:raise ValueError("archive scope")
        for k in ("index","first","last","signed_at_sequence"):seq(m[k])
        if type(m["count"]) is not int or not 1<=m["count"]<=MAX_ROWS or m["last"]-m["first"]+1!=m["count"] or m["signed_at_sequence"]<=m["last"]:raise ValueError("archive range")
        if type(m["raw_bytes"]) is not int or not 1<=m["raw_bytes"]<=MAX_SEGMENT:raise ValueError("archive length")
        for k in ("previous_manifest","previous_receipt","last_receipt","payload_sha256","raw_sha256","key_id"):sha(m[k])
        key=self.key_for(m["signed_at_sequence"])
        from cryptography.hazmat.primitives import serialization
        if m["key_id"]!=digest(key.public_bytes(serialization.Encoding.Raw,serialization.PublicFormat.Raw)):raise ValueError("archive signing key")
        try:key.verify(bytes.fromhex(e["signature"]),DOMAIN+canonical(m))
        except InvalidSignature as exc:raise ValueError("archive signature") from exc
        return m
    def _segment(self,record,*,payload=True):
        idx,first,last,manifest,blob=record
        m=self._verify_manifest(manifest)
        if (idx,first,last)!=(m["index"],m["first"],m["last"]):raise ValueError("archive index metadata")
        if not payload:return m,None
        if digest(blob)!=m["payload_sha256"]:raise ValueError("archive payload digest")
        try:raw=decompress(blob)
        except zlib.error as exc:raise ValueError("archive compression") from exc
        if digest(raw)!=m["raw_sha256"] or len(raw)!=m["raw_bytes"]:raise ValueError("archive raw digest")
        rows=unpack(raw)
        if len(rows)!=m["count"] or rows[0][0]!=first or rows[-1][0]!=last:raise ValueError("archive payload range")
        prev=m["previous_receipt"]
        for n,row in enumerate(rows,first):
            if row[0]!=n:raise ValueError("archive sequence gap")
            self.validate(row,prev)
            prev=digest(row[1])
        if prev!=m["last_receipt"]:raise ValueError("archive tip digest")
        return m,rows
    def _head(self,db):
        h=db.execute("SELECT idx,manifest_sha256 FROM retention_head WHERE id=1").fetchall()
        if len(h)!=1:raise ValueError("retention head missing")
        idx,hsh=h[0];seq(idx,0);sha(hsh)
        count,lo,hi=db.execute("SELECT count(*),min(idx),max(idx) FROM retention_segments").fetchone()
        if count!=idx or (idx and (lo,hi)!=(1,idx)):raise ValueError("retention segment missing")
        if not idx:
            if hsh!=ZERO:raise ValueError("retention genesis")
            return 0,ZERO,0,ZERO
        row=db.execute("SELECT idx,first_seq,last_seq,manifest,NULL FROM retention_segments WHERE idx=?",(idx,)).fetchone()
        if digest(row[3])!=hsh:raise ValueError("retention head digest")
        m,_=self._segment(row,payload=False)
        return idx,hsh,m["last"],m["last_receipt"]
    def _select(self):
        return "SELECT seq,receipt,"+("bundle" if self.bundles else "NULL")+" FROM records"
    def check_hot(self,db):
        """Bounded active history structure and signed archive-tip linkage.

        Full cold payload verification is explicit audit/readback, not an
        unbounded replay on every protected request.
        """
        idx,hsh,last,prev=self._head(db)
        count,lo,hi=db.execute("SELECT count(*),min(seq),max(seq) FROM records").fetchone()
        if not count:
            if idx:raise ValueError("missing current hot tip")
            return idx,hsh,last,prev
        if lo!=last+1 or hi-lo+1!=count or count>self.hot_rows+1:raise ValueError("hot history gap or capacity")
        row=db.execute(self._select()+" ORDER BY seq LIMIT 1").fetchone()
        self.validate(row,prev)
        return idx,hsh,last,prev
    def rotate(self,db,private,*,before_delete=None):
        """Caller holds BEGIN IMMEDIATE; never archive the current tip."""
        idx,hsh,last,prev=self.check_hot(db)
        count=db.execute("SELECT count(*) FROM records").fetchone()[0]
        if count<=self.hot_rows:return None
        tip=db.execute("SELECT max(seq) FROM records").fetchone()[0]
        # Archive a prefix, bounded both by row count and raw bytes.
        limit=min(count-1,max(1,self.hot_rows//2),MAX_ROWS)
        rows=[];parts=[];size=0;first_prev=prev
        for row in db.execute(self._select()+" ORDER BY seq LIMIT ?",(limit,)):
            b=row_bytes(row)
            if size+len(b)>MAX_SEGMENT:break
            if row[0]!=last+len(rows)+1:raise ValueError("archive prefix sequence")
            self.validate(row,prev)
            prev=digest(row[1]);parts.append(b);rows.append(row);size+=len(b)
        if not rows:raise ValueError("archive capacity")
        raw=b"".join(parts);payload=zlib.compress(raw,level=3)
        from cryptography.hazmat.primitives import serialization
        pub=private.public_key()
        m={"version":1,"scope":self.scope,"role":self.role,"index":idx+1,"first":rows[0][0],"last":rows[-1][0],"count":len(rows),
           "previous_manifest":hsh,"previous_receipt":first_prev,"last_receipt":prev,"payload_sha256":digest(payload),
           "raw_sha256":digest(raw),"raw_bytes":len(raw),"signed_at_sequence":tip,
           "key_id":digest(pub.public_bytes(serialization.Encoding.Raw,serialization.PublicFormat.Raw))}
        manifest=canonical({"body":m,"signature":private.sign(DOMAIN+canonical(m)).hex()})
        db.execute("INSERT INTO retention_segments VALUES(?,?,?,?,?)",(idx+1,m["first"],m["last"],manifest,payload))
        saved=db.execute("SELECT idx,first_seq,last_seq,manifest,payload FROM retention_segments WHERE idx=?",(idx+1,)).fetchone()
        if self._segment(saved)!=(m,rows):raise ValueError("archive readback")
        if before_delete:before_delete()
        deleted=db.execute("DELETE FROM records WHERE seq BETWEEN ? AND ?",(m["first"],m["last"]))
        if deleted.rowcount!=len(rows):raise ValueError("archive deletion mismatch")
        db.execute("UPDATE retention_head SET idx=?,manifest_sha256=? WHERE id=1",(idx+1,digest(manifest)))
        self.check_hot(db)
        return m
    def audit(self,db,*,visit=None):
        """Stream all segments and hot rows; no history is silently discarded."""
        head=self._head(db);idx,hsh,last,prev=0,ZERO,0,ZERO
        for record in db.execute("SELECT idx,first_seq,last_seq,manifest,payload FROM retention_segments ORDER BY idx"):
            m,rows=self._segment(record)
            if m["index"]!=idx+1 or m["first"]!=last+1 or m["previous_manifest"]!=hsh or m["previous_receipt"]!=prev:
                raise ValueError("archive chain gap or fork")
            for row in rows:
                if visit:visit(row)
            idx,hsh,last,prev=m["index"],digest(record[3]),m["last"],m["last_receipt"]
        if (idx,hsh,last,prev)!=head:raise ValueError("archive head mismatch")
        for row in db.execute(self._select()+" ORDER BY seq"):
            if row[0]!=last+1:raise ValueError("hot history gap")
            self.validate(row,prev)
            if visit:visit(row)
            last,prev=row[0],digest(row[1])
        self.check_hot(db)
        return {"segments":idx,"sequence":last,"tip_sha256":prev,"archive_head_sha256":hsh}
    def historical(self,db,number):
        """Verified historical row, never a current-authority replacement."""
        seq(number)
        found=None
        def visit(row):
            nonlocal found
            if row[0]==number:found=row
        self.audit(db,visit=visit)
        if found is None:raise ValueError("historical record unavailable")
        return found
