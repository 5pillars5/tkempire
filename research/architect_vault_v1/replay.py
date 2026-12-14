"""Synthetic durable replay prototype; no installer, provisioning or live key.

Requires an explicitly prepared, dedicated local POSIX directory (0700).
No automated pruning: rotate gateway key and retire the epoch before removal.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat

class DurableReplay:
    def __init__(self, root, forbidden_roots, capacity=4096):
        root=Path(root)
        if not root.is_absolute() or root.resolve(strict=True)!=root:
            raise ValueError("canonical absolute replay directory required")
        if type(capacity) is not int or not 1<=capacity<=4096:
            raise ValueError("invalid capacity")
        forbidden_roots=tuple(forbidden_roots)
        if len(forbidden_roots)<2:
            raise ValueError("repository and webroot boundaries required")
        for path in forbidden_roots:
            path=Path(path).resolve(strict=True)
            if root==path or root.is_relative_to(path) or path.is_relative_to(root):
                raise ValueError("replay directory overlap")
        self.root,self.capacity=root,capacity
        self.identity=None
        fd=self._directory()
        try:
            st=os.fstat(fd)
            self.identity=(st.st_dev,st.st_ino)
        finally:
            os.close(fd)
    def _directory(self):
        fd=os.open(self.root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        try:
            st=os.fstat(fd)
            if st.st_uid!=os.geteuid() or stat.S_IMODE(st.st_mode)!=0o700:
                raise ValueError("replay directory mode/owner")
            if self.identity is not None and self.identity!=(st.st_dev,st.st_ino):
                raise ValueError("replay directory replaced")
            return fd
        except BaseException:
            os.close(fd)
            raise
    def consume(self,claims):
        # Claims already verified by the caller. Scope the marker to issuer,
        # audience, owner and jti, never store the bearer assertion.
        values=[claims[k] for k in ("iss","aud","sub","jti")]
        if any(not isinstance(v,str) or not v or len(v)>512 for v in values):
            raise ValueError("invalid replay identity")
        if not re.fullmatch(r"[A-Za-z0-9_-]{24,128}",values[-1]):
            raise ValueError("invalid replay id")
        name=hashlib.sha256(json.dumps(values,separators=(",",":"),ensure_ascii=True).encode()).hexdigest()
        directory=None
        try:
            directory=self._directory()
            # Linux local filesystem only: exclusive cross-process lock, no wait
            # under contention. Capacity and marker creation share this lock.
            fcntl.flock(directory,fcntl.LOCK_EX|fcntl.LOCK_NB)
            existing=os.listdir(directory)
            if len(existing)>=self.capacity or any(not re.fullmatch(r"[0-9a-f]{64}",x) for x in existing):
                raise ValueError("replay capacity or unexpected file")
            fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=directory)
            try:
                os.fchmod(fd,0o600)
                # Marker existence, not contents, is authoritative. An empty
                # marker after interruption is consumed; never remove it on error.
                os.fsync(fd)
            finally:
                os.close(fd)
            os.fsync(directory)
        except OSError as e:
            raise ValueError("durable replay denied or unavailable") from e
        finally:
            if directory is not None:
                os.close(directory)
