"""Private atomic synthetic FDA spool/projection fixture, never a live consumer.

Local POSIX filesystem only; single cooperating writer, lock and immutable
hash-addressed files. No provisioning, live receipt acceptance or public API.
"""
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import stat
from urllib.parse import urlsplit

SOURCES=("FDA","CT","RSS","SEC")
CATEGORIES={"FDA":"FDA_SUBMISSION_APPROVED","CT":"PHASE3_RECORD_UPDATE","RSS":"FDA_NEWS_REVIEW_REQUIRED","SEC":"ISSUER_FILING_REVIEW_REQUIRED"}
HOSTS={"FDA":"api.fda.gov","CT":"clinicaltrials.gov","RSS":"www.fda.gov","SEC":"data.sec.gov"}
LIMIT=1_048_576
ZERO="0"*64

def canonical(x):
    return json.dumps(x,sort_keys=True,separators=(",",":"),ensure_ascii=False,allow_nan=False).encode("utf-8")

def digest(raw):
    return hashlib.sha256(raw).hexdigest()

def strict_json(raw):
    def pairs(items):
        result={}
        for k,v in items:
            if k in result:
                raise ValueError("duplicate JSON key")
            result[k]=v
        return result
    return json.loads(raw,object_pairs_hook=pairs,parse_constant=lambda x:(_ for _ in ()).throw(ValueError("invalid constant")))

def timestamp(s):
    if not isinstance(s,str) or not s.endswith("Z"):
        raise ValueError("UTC timestamp required")
    return dt.datetime.fromisoformat(s[:-1]+"+00:00")

def sha(x):
    if not isinstance(x,str) or not re.fullmatch(r"[0-9a-f]{64}",x):
        raise ValueError("digest required")
    return x

def validate(receipt,now):
    keys={"mode","source","source_url","observed_at","coverage","payload","payload_sha256"}
    if not isinstance(receipt,dict) or set(receipt) not in (keys,keys|{"fixture_origin"}) or receipt["mode"]!="SYNTHETIC_ONLY":
        raise ValueError("synthetic receipt required")
    if "fixture_origin" in receipt:
        from phase6_fixtures import verify_origin
        verify_origin(receipt)
    source=receipt["source"]
    if source not in SOURCES or receipt["coverage"] not in {"COMPLETE_QUERY","PARTIAL_QUERY"}:
        raise ValueError("source/coverage")
    u=urlsplit(receipt["source_url"])
    if u.scheme!="https" or u.netloc!=HOSTS[source] or u.username or u.password:
        raise ValueError("source URL")
    t=timestamp(receipt["observed_at"])
    if not 0<=(now-t).total_seconds()<=86400:
        raise ValueError("receipt future/stale")
    payload=receipt["payload"]
    if sha(receipt["payload_sha256"])!=digest(canonical(payload)):
        raise ValueError("payload hash")
    if not isinstance(payload,list) or len(payload)>200:
        raise ValueError("bounded payload")
    rows={}
    for row in payload:
        if (not isinstance(row,dict) or set(row)!={"id","category","title","observed_at"}
                or row["category"]!=CATEGORIES[source] or not isinstance(row["title"],str)
                or not row["title"].startswith("SYNTHETIC ") or len(row["title"])>240
                or not isinstance(row["id"],str) or not re.fullmatch(r"[A-Za-z0-9_.:-]{1,100}",row["id"])):
            raise ValueError("synthetic event schema/category")
        if timestamp(row["observed_at"])!=t:
            raise ValueError("event/receipt time mismatch")
        key=row["id"]
        if key in rows and rows[key]!=row:
            raise ValueError("conflicting revision within receipt")
        rows[key]=row
    return sorted(rows.values(),key=lambda r:r["id"])

def verify_generation(data,read_receipt):
    """Reconstruct canonical synthetic projection from exact receipt bytes."""
    obj=strict_json(data)
    fields={"mode","generated_at","sources","publication","execution"}
    if (not isinstance(obj,dict) or set(obj) not in (fields,fields|{"run_journal"})
            or obj["mode"]!="SYNTHETIC_ONLY" or obj["publication"]!="DISABLED" or obj["execution"]!="DISABLED"
            or not isinstance(obj["sources"],dict) or set(obj["sources"])!=set(SOURCES)
            or canonical(obj)!=data):
        raise ValueError("generation schema")
    generated=timestamp(obj["generated_at"])
    expected=None
    if "run_journal" in obj:
        from phase6_fixtures import verify_run
        expected=verify_run(obj["run_journal"],generated)
    for source,entry in obj["sources"].items():
        if (not isinstance(entry,dict) or set(entry)!={"status","observed_at","receipt_sha256","rows","retained","market_cap","outcomes"}
                or entry["market_cap"]!="UNKNOWN" or entry["outcomes"]!="UNQUALIFIED"
                or type(entry["retained"]) is not bool or not isinstance(entry["rows"],list)):
            raise ValueError("projection schema")
        success=entry["status"] in {"COMPLETE_QUERY","PARTIAL_QUERY"}
        if not success and entry["status"] not in {"ERROR","STALE","MISSING"}:
            raise ValueError("projection status")
        if expected is not None:
            good,bad=expected
            status=good[source]["coverage"] if source in good else bad[source]
            if entry["status"]!=status:
                raise ValueError("run coverage mismatch")
            if source in good and (entry["receipt_sha256"]!=digest(canonical(good[source]))
                                   or entry["observed_at"]!=good[source]["observed_at"]):
                raise ValueError("current receipt must bind run journal")
        if entry["receipt_sha256"] is None:
            if success or entry["retained"] or entry["observed_at"] is not None or entry["rows"]!=[]:
                raise ValueError("projection without receipt")
            continue
        receipt=sha(entry["receipt_sha256"])
        blob=read_receipt(receipt)
        if digest(blob)!=receipt:
            raise ValueError("receipt readback")
        r=strict_json(blob)
        if (not isinstance(r,dict) or canonical(r)!=blob or r.get("source")!=source
                or r.get("observed_at")!=entry["observed_at"]):
            raise ValueError("source receipt mismatch")
        observed=timestamp(entry["observed_at"])
        if observed>generated:
            raise ValueError("future receipt in generation")
        # Retained receipts may be arbitrarily old: validate their original
        # schema and payload at observation time, not against a newer clock.
        # Current successful receipts must meet the generation-time age cap.
        reconstructed=validate(r,generated if success else observed)
        if entry["rows"]!=reconstructed or entry["retained"]!=(not success):
            raise ValueError("receipt projection mismatch")
        if success and entry["status"]!=r["coverage"]:
            raise ValueError("receipt coverage mismatch")
    return obj

class AtomicSpool:
    def __init__(self,root,forbidden_roots):
        root=Path(root)
        if not root.is_absolute() or root.resolve(strict=True)!=root:
            raise ValueError("canonical private path required")
        forbidden_roots=tuple(forbidden_roots)
        if len(forbidden_roots)<2:
            raise ValueError("explicit repository/webroot required")
        for x in forbidden_roots:
            x=Path(x).resolve(strict=True)
            if root==x or root.is_relative_to(x) or x.is_relative_to(root):
                raise ValueError("public overlap")
        self.root=root
        self.identity=None
        fd=self._open()
        try:
            s=os.fstat(fd)
            self.identity=(s.st_dev,s.st_ino)
        finally:
            os.close(fd)
    def _open(self):
        fd=os.open(self.root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        try:
            s=os.fstat(fd)
            if s.st_uid!=os.geteuid() or stat.S_IMODE(s.st_mode)!=0o700 or (self.identity is not None and self.identity!=(s.st_dev,s.st_ino)):
                raise ValueError("private directory changed")
            return fd
        except BaseException:
            os.close(fd)
            raise
    def _read(self,d,name):
        fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=d)
        try:
            s=os.fstat(fd)
            if not stat.S_ISREG(s.st_mode) or s.st_uid!=os.geteuid() or stat.S_IMODE(s.st_mode)!=0o600 or s.st_nlink!=1 or s.st_size>LIMIT:
                raise ValueError("private object boundary")
            with os.fdopen(fd,"rb",closefd=False) as f:
                raw=f.read(LIMIT+1)
            if len(raw)>LIMIT:
                raise ValueError("oversize")
            return raw
        finally:
            os.close(fd)
    def _temp(self,d,raw):
        if len(raw)>LIMIT:
            raise ValueError("oversize")
        name=".tmp-"+secrets.token_hex(16)
        fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=d)
        try:
            os.fchmod(fd,0o600)
            with os.fdopen(fd,"wb",closefd=False) as f:
                f.write(raw);f.flush();os.fsync(fd)
        finally:
            os.close(fd)
        return name
    def _immutable(self,d,raw,prefix):
        h=digest(raw)
        name=prefix+h+".json"
        try:
            existing=self._read(d,name)
        except FileNotFoundError:
            temp=self._temp(d,raw)
            try:
                # Lock excludes cooperating readers/writers during temporary hard link.
                os.link(temp,name,src_dir_fd=d,dst_dir_fd=d,follow_symlinks=False)
            finally:
                os.unlink(temp,dir_fd=d)
            os.fsync(d)
            existing=self._read(d,name)
        if existing!=raw or digest(existing)!=h:
            raise ValueError("immutable readback")
        return h
    def _current(self,d):
        try:
            raw=self._read(d,"CURRENT")
        except FileNotFoundError:
            return None
        h=sha(raw.decode("ascii"))
        data=self._read(d,"generation-"+h+".json")
        if digest(data)!=h:
            raise ValueError("generation hash mismatch")
        return verify_generation(data,lambda h:self._read(d,"receipt-"+h+".json"))
    def read(self):
        """Verified forensic snapshot, NOT a current-freshness display API."""
        d=self._open()
        try:
            fcntl.flock(d,fcntl.LOCK_SH|fcntl.LOCK_NB)
            return self._current(d)
        finally:
            os.close(d)
    def export_material(self):
        """Read verified generation and all referenced receipts under one lock."""
        d=self._open()
        try:
            fcntl.flock(d,fcntl.LOCK_SH|fcntl.LOCK_NB)
            obj=self._current(d)
            if obj is None:
                raise ValueError("no generation")
            receipts={}
            for entry in obj["sources"].values():
                h=entry["receipt_sha256"]
                if h is not None:
                    raw=self._read(d,"receipt-"+sha(h)+".json")
                    if digest(raw)!=h:
                        raise ValueError("receipt readback")
                    receipts[h]=strict_json(raw)
            verify_generation(canonical(obj),lambda h:canonical(receipts[h]))
            return obj,receipts
        finally:
            os.close(d)

    def read_fresh(self,*,now,max_age_seconds=3600):
        """Derived, read-time source health without rewriting evidence.

        The synthetic display consumer must use this method, never read().
        Time is explicit to avoid inventing freshness in offline fixtures.
        """
        if not isinstance(now,dt.datetime) or now.tzinfo is None or now.utcoffset()!=dt.timedelta(0):
            raise ValueError("UTC clock")
        if type(max_age_seconds) is not int or not 1<=max_age_seconds<=86400:
            raise ValueError("invalid freshness bound")
        obj=self.read()
        if obj is None:
            return None
        if now<timestamp(obj["generated_at"]):
            raise ValueError("reader clock rollback")
        view={}
        for source,entry in obj["sources"].items():
            observed=entry["observed_at"]
            age=None if observed is None else (now-timestamp(observed)).total_seconds()
            if age is not None and age<0:
                raise ValueError("future receipt")
            ok=entry["status"] in {"COMPLETE_QUERY","PARTIAL_QUERY"}
            fresh=ok and age is not None and age<=max_age_seconds
            effective=entry["status"] if fresh or not ok else "STALE"
            view[source]={**entry,"effective_status":effective,"fresh":fresh,"age_seconds":age}
        return {"mode":"SYNTHETIC_ONLY","generated_at":obj["generated_at"],
                "checked_at":now.isoformat().replace("+00:00","Z"),"sources":view,
                "publication":"DISABLED","execution":"DISABLED"}

    def publish(self,*,receipts,failures,now,before_pointer=None,after_pointer=None,run_journal=None):
        if not isinstance(now,dt.datetime) or now.tzinfo is None or now.utcoffset()!=dt.timedelta(0):
            raise ValueError("UTC clock")
        if not isinstance(receipts,dict) or not isinstance(failures,dict) or set(receipts)&set(failures) or set(receipts)|set(failures)!=set(SOURCES):
            raise ValueError("explicit verdict for each source")
        if any(v not in {"ERROR","STALE","MISSING"} for v in failures.values()):
            raise ValueError("failure class")
        # Existing Phase 6 callers carry the report in successful receipts.
        # Complete failures must supply their report explicitly.
        origins=[r["fixture_origin"] for r in receipts.values() if isinstance(r,dict) and "fixture_origin" in r]
        if run_journal is None and origins:
            run_journal=origins[0]
        if run_journal is not None:
            from phase6_fixtures import verify_run
            expected=verify_run(run_journal,now)
            if canonical(expected)!=canonical([receipts,failures]):
                raise ValueError("run input does not match journal")
        d=self._open()
        try:
            fcntl.flock(d,fcntl.LOCK_EX|fcntl.LOCK_NB)
            old=self._current(d)
            if old is not None and now<timestamp(old["generated_at"]):
                raise ValueError("generation clock rollback")
            sources={}
            for source in SOURCES:
                if source in receipts:
                    r=receipts[source]
                    if r.get("source")!=source:
                        raise ValueError("source mismatch")
                    rows=validate(r,now)
                    prior=old["sources"][source] if old else None
                    if prior and prior["observed_at"] is not None and timestamp(r["observed_at"])<timestamp(prior["observed_at"]):
                        raise ValueError("source clock rollback")
                    rh=self._immutable(d,canonical(r),"receipt-")
                    if prior and prior["observed_at"]==r["observed_at"] and prior["receipt_sha256"]!=rh:
                        raise ValueError("same-time receipt conflict")
                    sources[source]={"status":r["coverage"],"observed_at":r["observed_at"],"receipt_sha256":rh,
                                     "rows":rows,"retained":False,"market_cap":"UNKNOWN","outcomes":"UNQUALIFIED"}
                else:
                    prior=old["sources"][source] if old else None
                    sources[source]={"status":failures[source],"observed_at":prior["observed_at"] if prior else None,
                                     "receipt_sha256":prior["receipt_sha256"] if prior else None,
                                     "rows":prior["rows"] if prior else [],"retained":bool(prior and prior["receipt_sha256"]),
                                     "market_cap":"UNKNOWN","outcomes":"UNQUALIFIED"}
            obj={"mode":"SYNTHETIC_ONLY","generated_at":now.isoformat().replace("+00:00","Z"),"sources":sources,
                 "publication":"DISABLED","execution":"DISABLED"}
            if run_journal is not None:
                obj["run_journal"]=run_journal
            elif old is not None and "run_journal" in old:
                raise ValueError("phase 6 run journal required")
            verify_generation(canonical(obj),lambda h:self._read(d,"receipt-"+h+".json"))
            h=self._immutable(d,canonical(obj),"generation-")
            temp=self._temp(d,h.encode("ascii"))
            try:
                if before_pointer is not None:
                    before_pointer()
                os.replace(temp,"CURRENT",src_dir_fd=d,dst_dir_fd=d)
                os.fsync(d)
                if after_pointer is not None:
                    after_pointer()
            finally:
                try:os.unlink(temp,dir_fd=d)
                except FileNotFoundError:pass
            if self._current(d)!=obj:
                raise ValueError("generation readback")
            return h,obj
        finally:
            os.close(d)
