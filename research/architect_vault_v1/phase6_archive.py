"""Phase 6 local synthetic signed-bundle handoff; no installer or live authority."""
from dataclasses import asdict
import datetime as dt
import fcntl
import os
from pathlib import Path
import secrets
import stat
from private_spool import canonical,digest,sha,strict_json,timestamp
from signed_archive import Anchor,anchor_from,verify_candidate,verify_current,MAX_BUNDLE,epoch_ok
from vault import SECTIONS

def require_phase6(raw,*,previous=None,transition=False):
    """After signed archive verification, at stage, commit and read."""
    body=strict_json(raw)["body"]
    gen,receipts=body["generation"],body["receipts"]
    if "run_journal" not in gen or any("fixture_origin" not in r for r in receipts.values()):
        raise ValueError("phase 6 journal and receipt provenance required")
    if transition:
        for source,e in gen["sources"].items():
            if e["status"] in {"COMPLETE_QUERY","PARTIAL_QUERY"}:continue
            prior=None if previous is None else previous["sources"][source]
            for field in ("observed_at","receipt_sha256","rows"):
                expected=([] if field=="rows" else None) if prior is None else prior[field]
                if e[field]!=expected:
                    raise ValueError("failed source must retain last committed evidence")
    return gen

class GroupArchive:
    """Separate writer/authority and group-reader paths; exact local UID/GID modes.

    A compromised writer can delete or corrupt its files, causing denial, not
    authorization. A separately protected anchor is required; host-wide rollback
    and authority compromise are not solved by this local fixture.
    """
    def __init__(self,*,evidence,authority,forbidden_roots,writer_uid,reader_gid,authority_uid,public,epoch):
        self.evidence,self.authority=Path(evidence),Path(authority)
        self.writer,self.group,self.admin=writer_uid,reader_gid,authority_uid
        self.public,self.epoch=public,epoch_ok(epoch)
        self.identity={}
        all_roots=tuple(Path(p).resolve(strict=True) for p in forbidden_roots)
        if len(all_roots)<2:raise ValueError("explicit public boundaries")
        for path,other in ((self.evidence,self.authority),(self.authority,self.evidence)):
            if not path.is_absolute() or path.resolve(strict=True)!=path:
                raise ValueError("canonical private directory")
            for x in all_roots+(other,):
                if path==x or path.is_relative_to(x) or x.is_relative_to(path):
                    raise ValueError("private path overlap")
            # The isolated writer must never open the authority directory.
            if path==self.authority and os.geteuid()==self.writer and self.writer!=self.admin:
                continue
            d=self._open(path)
            try:
                s=os.fstat(d);self.identity[path]=(s.st_dev,s.st_ino)
            finally:os.close(d)
    def _open(self,path):
        d=os.open(path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        try:
            s=os.fstat(d);uid,mode=(self.writer,0o2750) if path==self.evidence else (self.admin,0o750)
            if s.st_uid!=uid or s.st_gid!=self.group or stat.S_IMODE(s.st_mode)!=mode:
                raise ValueError("directory ownership or mode")
            if path in self.identity and self.identity[path]!=(s.st_dev,s.st_ino):
                raise ValueError("directory replaced")
            return d
        except BaseException:os.close(d);raise
    def _read(self,d,name,uid,limit):
        fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=d)
        try:
            s=os.fstat(fd)
            if (not stat.S_ISREG(s.st_mode) or s.st_uid!=uid or s.st_gid!=self.group
                    or stat.S_IMODE(s.st_mode)!=0o640 or s.st_nlink!=1 or s.st_size>limit):
                raise ValueError("object boundary")
            with os.fdopen(fd,"rb",closefd=False) as f:raw=f.read(limit+1)
            if not 1<=len(raw)<=limit:raise ValueError("object bounds")
            return raw
        finally:os.close(fd)
    def _temp(self,d,raw):
        name=".stage-"+secrets.token_hex(16)
        fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o640,dir_fd=d)
        try:
            s=os.fstat(fd)
            if s.st_gid!=self.group:
                os.fchown(fd,-1,self.group)
            os.fchmod(fd,0o640)
            with os.fdopen(fd,"wb",closefd=False) as f:f.write(raw);f.flush();os.fsync(fd)
        finally:os.close(fd)
        return name
    def _anchor(self,d):
        raw=self._read(d,"ANCHOR",self.admin,4096)
        a=anchor_from(strict_json(raw))
        if canonical(asdict(a))!=raw or a.epoch!=self.epoch:
            raise ValueError("anchor identity")
        return a
    def _bundle(self,a):
        d=self._open(self.evidence)
        try:
            fcntl.flock(d,fcntl.LOCK_SH|fcntl.LOCK_NB)
            return self._read(d,"bundle-"+sha(a.bundle_sha256)+".json",self.writer,MAX_BUNDLE)
        finally:os.close(d)
    def stage(self,raw,*,previous):
        if os.geteuid()!=self.writer:raise ValueError("writer identity")
        a=verify_candidate(raw,self.public,epoch=self.epoch,previous=previous)
        require_phase6(raw)
        d=self._open(self.evidence)
        try:
            fcntl.flock(d,fcntl.LOCK_EX|fcntl.LOCK_NB)
            name="bundle-"+a.bundle_sha256+".json"
            try:existing=self._read(d,name,self.writer,MAX_BUNDLE)
            except FileNotFoundError:
                tmp=self._temp(d,raw)
                try:os.link(tmp,name,src_dir_fd=d,dst_dir_fd=d,follow_symlinks=False)
                finally:os.unlink(tmp,dir_fd=d)
                os.fsync(d)
                existing=self._read(d,name,self.writer,MAX_BUNDLE)
            if existing!=raw:raise ValueError("staged readback")
            return a
        finally:os.close(d)
    def commit(self,candidate,*,previous,bootstrap=False,before_pointer=None,after_pointer=None):
        if os.geteuid()!=self.admin or type(candidate) is not Anchor:raise ValueError("authority identity")
        d=self._open(self.authority)
        try:
            fcntl.flock(d,fcntl.LOCK_EX|fcntl.LOCK_NB)
            try:current=self._anchor(d)
            except FileNotFoundError:
                if bootstrap is not True or previous is not None or os.listdir(d):raise ValueError("missing anchor")
                current=None
            if current!=previous or (current is not None and bootstrap):raise ValueError("anchor CAS")
            raw=self._bundle(candidate)
            if verify_candidate(raw,self.public,epoch=self.epoch,previous=current)!=candidate:
                raise ValueError("candidate identity")
            prior=None
            if current is not None:
                previous_raw=self._bundle(current)
                prior=verify_current(previous_raw,self.public,current)
                require_phase6(previous_raw)
            require_phase6(raw,previous=prior,transition=True)
            tmp=self._temp(d,canonical(asdict(candidate)))
            try:
                if before_pointer is not None:before_pointer()
                os.replace(tmp,"ANCHOR",src_dir_fd=d,dst_dir_fd=d);os.fsync(d)
                if after_pointer is not None:after_pointer()
            finally:
                try:os.unlink(tmp,dir_fd=d)
                except FileNotFoundError:pass
            if self._anchor(d)!=candidate:raise ValueError("authority readback")
            return candidate
        finally:os.close(d)
    def current(self):
        if os.geteuid()==self.writer and self.writer!=self.admin:
            raise ValueError("writer cannot read authority")
        d=self._open(self.authority)
        try:
            fcntl.flock(d,fcntl.LOCK_SH|fcntl.LOCK_NB)
            a=self._anchor(d)
            raw=self._bundle(a)
            gen=verify_current(raw,self.public,a)
            require_phase6(raw)
            return a,gen
        finally:os.close(d)

class ArchiveProjection:
    """Vault read() contract; returns only allowlisted synthetic display fields."""
    def __init__(self,archive,clock,max_age=3600):
        if type(max_age) is not int or not 1<=max_age<=86400:raise ValueError("freshness bound")
        self.archive,self.clock,self.max_age=archive,clock,max_age
    def read(self):
        a,gen=self.archive.current()
        now=dt.datetime.fromtimestamp(self.clock(),dt.timezone.utc)
        if now<timestamp(gen["generated_at"]):raise ValueError("reader clock rollback")
        sections={k:[] for k in SECTIONS}
        for source,section in (("FDA","FDA approvals"),("CT","Clinical trials"),("SEC","SEC filings"),("RSS","FDA news")):
            e=gen["sources"][source]
            age=None if e["observed_at"] is None else (now-timestamp(e["observed_at"])).total_seconds()
            if age is not None and age<0:raise ValueError("future evidence")
            good=e["status"] in {"COMPLETE_QUERY","PARTIAL_QUERY"}
            fresh=good and age is not None and age<=self.max_age
            status=e["status"] if fresh or not good else "STALE"
            sections[section].append({"title":"Source coverage","status":status,
                    "detail":"Observed "+(e["observed_at"] or "UNKNOWN")+"; synthetic; retained="+str(e["retained"]).lower()})
            for row in e["rows"]:
                sections[section].append({"title":row["title"],"status":status,"detail":"Research only; market cap UNKNOWN"})
        sections["Small-cap watchlist"]=[{"title":"No qualified market cap","status":"UNKNOWN","detail":"Synthetic only"}]
        sections["Historical outcomes"]=[{"title":"No qualified outcome","status":"UNQUALIFIED","detail":"Synthetic only"}]
        return {"mode":"SYNTHETIC_ONLY","sections":sections}
