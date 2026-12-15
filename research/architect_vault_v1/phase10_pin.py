"""Synthetic external pin holder: durable receipt acknowledgment, no service I/O.

Separate private directory and a public-only anchor verifier. The disposable
test parent owns this object; the authority child receives only an ACK.
Same UID/host and fork-inherited fixture memory are NOT real independent custody.
"""
from contextlib import contextmanager
import fcntl
import os
import secrets
import stat

from phase10_recovery import ANCHOR, MAX_RECORDS, MODE, integer, keys, require, safe_root
from phase7_witness import verify
from private_spool import ZERO, canonical, digest, sha, strict_json


class DurableSyntheticPin:
    def __init__(self,root,scope,anchor_public,*,forbidden_roots,create=False):
        require(len(forbidden_roots)>=3,"external pin root boundaries")
        self.root=safe_root(root,forbidden_roots)
        self.scope=sha(scope);self.anchor_public=anchor_public
        st=self.root.lstat();self.identity=(st.st_dev,st.st_ino)
        if create:
            require(not list(self.root.iterdir()),"explicit empty pin root")
            with self.directory() as d:
                fd=os.open("pin.lock",os.O_CREAT|os.O_EXCL|os.O_RDWR|os.O_NOFOLLOW,0o600,dir_fd=d)
                try:os.fsync(fd)
                finally:os.close(fd)
                os.fsync(d)
                with self.locked() as locked:
                    self._write(locked,self.record(0,ZERO))
        self.read()

    def record(self,seq,pin):
        return {"version":1,"mode":MODE,"scope":self.scope,"sequence":seq,"pin":pin}

    @contextmanager
    def directory(self):
        fd=os.open(self.root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        try:
            st=os.fstat(fd)
            require((st.st_dev,st.st_ino)==self.identity and st.st_uid==os.geteuid()
                    and stat.S_IMODE(st.st_mode)==0o700,"pin root replaced")
            yield fd
        finally:os.close(fd)

    @staticmethod
    def private_file(fd):
        st=os.fstat(fd)
        require(stat.S_ISREG(st.st_mode) and st.st_uid==os.geteuid()
                and stat.S_IMODE(st.st_mode)==0o600 and st.st_nlink==1,
                "pin file boundary")

    @contextmanager
    def locked(self):
        with self.directory() as d:
            fd=os.open("pin.lock",os.O_RDWR|os.O_NOFOLLOW,dir_fd=d)
            try:
                self.private_file(fd);fcntl.flock(fd,fcntl.LOCK_EX)
                yield d
            finally:os.close(fd)

    def _read(self,d):
        try:fd=os.open("pin.json",os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=d)
        except FileNotFoundError as exc:raise ValueError("external pin missing: HOLD") from exc
        try:
            self.private_file(fd)
            require(0<os.fstat(fd).st_size<=1024,"pin size")
            with os.fdopen(fd,"rb",closefd=False) as stream:raw=stream.read(1025)
        finally:os.close(fd)
        require(len(raw)<=1024,"pin size")
        record=strict_json(raw);keys(record,"version mode scope sequence pin")
        seq=integer(record["sequence"],0,MAX_RECORDS);pin=sha(record["pin"])
        require(type(record["version"]) is int and record==self.record(seq,pin)
                and canonical(record)==raw and ((seq==0)==(pin==ZERO)),
                "pin scope/schema")
        return record

    def _write(self,d,record):
        name=".pin-"+secrets.token_hex(16)
        fd=os.open(name,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600,dir_fd=d)
        try:
            with os.fdopen(fd,"wb") as stream:
                stream.write(canonical(record));stream.flush();os.fsync(stream.fileno())
            os.replace(name,"pin.json",src_dir_fd=d,dst_dir_fd=d)
            os.fsync(d)
            require(self._read(d)==record,"durable pin readback disagreement")
        finally:
            try:os.unlink(name,dir_fd=d)
            except FileNotFoundError:pass

    def read(self):
        with self.locked() as d:return self._read(d)

    def acknowledge(self,expected,raw_anchor):
        # Explicit CAS plus signature, scope, predecessor and monotonic sequence.
        # No journal scan, latest inference, automatic repair or reset.
        require(type(raw_anchor) is bytes and 1<=len(raw_anchor)<=4096,"anchor envelope")
        body=verify(ANCHOR,raw_anchor,self.anchor_public)
        keys(body,"version scope seq previous receipt at")
        integer(body["at"],0,2**53-1);sha(body["receipt"])
        with self.locked() as d:
            prior=self._read(d)
            require(prior["pin"]==sha(expected),"external pin CAS")
            require(type(body["version"]) is int and body["version"]==1
                    and body["scope"]==self.scope and body["previous"]==prior["pin"]
                    and integer(body["seq"],1,MAX_RECORDS)==prior["sequence"]+1,
                    "anchor scope/predecessor/sequence")
            record=self.record(body["seq"],digest(raw_anchor))
            self._write(d,record)
            return record
