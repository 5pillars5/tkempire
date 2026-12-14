"""Authenticated synthetic FDA snapshots, external rollback checkpoint and AEAD.

No actual collector, key provisioning, network service or live data. Trust
anchor belongs to a separately controlled authority; rolling that authority
back is outside this local prototype's guarantees.
"""
from dataclasses import dataclass,asdict
import fcntl
import hmac
import os
from pathlib import Path
import re
import secrets

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey,Ed25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.exceptions import InvalidSignature,InvalidTag
from private_spool import AtomicSpool,canonical,digest,strict_json,sha,timestamp,verify_generation

MAX_BUNDLE=6*1024*1024
DOMAIN=b"architect-vault-signed-snapshot-v1\x00"
BACKUP=b"architect-vault-backup-v1\x00"
ZERO="0"*64

def epoch_ok(epoch):
    if not isinstance(epoch,str) or not re.fullmatch(r"[A-Za-z0-9_-]{24,64}",epoch):
        raise ValueError("explicit epoch required")
    return epoch

@dataclass(frozen=True)
class Anchor:
    epoch: str
    sequence: int
    bundle_sha256: str
    generated_at: str

    def __post_init__(self):
        epoch_ok(self.epoch)
        sha(self.bundle_sha256)
        timestamp(self.generated_at)
        if type(self.sequence) is not int or not 1<=self.sequence<=2**53-1:
            raise ValueError("invalid sequence")

def anchor_from(obj):
    if not isinstance(obj,dict) or set(obj)!={"epoch","sequence","bundle_sha256","generated_at"}:
        raise ValueError("anchor schema")
    return Anchor(**obj)

def material(body):
    if not isinstance(body,dict) or set(body)!={"version","mode","epoch","sequence","previous_sha256","generation","receipts"}:
        raise ValueError("signed body schema")
    if type(body["version"]) is not int or body["version"]!=1 or body["mode"]!="SYNTHETIC_ONLY":
        raise ValueError("synthetic signed snapshot only")
    epoch_ok(body["epoch"])
    sha(body["previous_sha256"])
    if type(body["sequence"]) is not int or not 1<=body["sequence"]<=2**53-1:
        raise ValueError("sequence")
    receipts=body["receipts"]
    if not isinstance(receipts,dict) or len(receipts)>4:
        raise ValueError("receipt manifest")
    for h,r in receipts.items():
        if sha(h)!=digest(canonical(r)):
            raise ValueError("receipt manifest hash")
    gen=verify_generation(canonical(body["generation"]),lambda h:canonical(receipts[h]))
    required={e["receipt_sha256"] for e in gen["sources"].values() if e["receipt_sha256"] is not None}
    if set(receipts)!=required:
        raise ValueError("unreferenced receipt")
    return gen

def _inspect(raw,public):
    if not isinstance(public,Ed25519PublicKey) or not isinstance(raw,bytes) or not 1<=len(raw)<=MAX_BUNDLE:
        raise ValueError("bounded signed bundle required")
    try:
        envelope=strict_json(raw)
        if (not isinstance(envelope,dict) or set(envelope)!={"body","signature"}
                or canonical(envelope)!=raw or not isinstance(envelope["signature"],str)
                or not re.fullmatch(r"[0-9a-f]{128}",envelope["signature"])):
            raise ValueError("signature envelope")
        body=envelope["body"]
        public.verify(bytes.fromhex(envelope["signature"]),DOMAIN+canonical(body))
        gen=material(body)
        anchor=Anchor(body["epoch"],body["sequence"],digest(raw),gen["generated_at"])
        return anchor,body
    except (InvalidSignature,KeyError,TypeError,ValueError,UnicodeError) as exc:
        raise ValueError("signed snapshot denied") from exc

def verify_candidate(raw,public,*,epoch,previous):
    anchor,body=_inspect(raw,public)
    if anchor.epoch!=epoch_ok(epoch):
        raise ValueError("wrong epoch")
    if previous is None:
        if anchor.sequence!=1 or body["previous_sha256"]!=ZERO:
            raise ValueError("invalid genesis")
    elif (type(previous) is not Anchor or previous.epoch!=anchor.epoch
          or anchor.sequence!=previous.sequence+1
          or not hmac.compare_digest(body["previous_sha256"],previous.bundle_sha256)
          or timestamp(anchor.generated_at)<=timestamp(previous.generated_at)):
        raise ValueError("rollback, fork or sequence jump")
    return anchor

def sign_snapshot(spool,private,*,epoch,previous):
    if not isinstance(private,Ed25519PrivateKey):
        raise ValueError("signing authority required")
    gen,receipts=spool.export_material()
    body={"version":1,"mode":"SYNTHETIC_ONLY","epoch":epoch_ok(epoch),
          "sequence":1 if previous is None else previous.sequence+1,
          "previous_sha256":ZERO if previous is None else previous.bundle_sha256,
          "generation":gen,"receipts":receipts}
    raw=canonical({"body":body,"signature":private.sign(DOMAIN+canonical(body)).hex()})
    verify_candidate(raw,private.public_key(),epoch=epoch,previous=previous)
    return raw

def verify_current(raw,public,expected):
    """Read-only verification against an independently supplied exact anchor."""
    if type(expected) is not Anchor:
        raise ValueError("trusted anchor required")
    found,body=_inspect(raw,public)
    if found!=expected:
        raise ValueError("rollback or uncommitted snapshot")
    return body["generation"]

class AnchorStore:
    """Separate, owner-controlled, local durable anchor authority fixture.

    No automatic bootstrap after deletion; operator must explicitly establish
    an epoch. A normal read or advance fails if the anchor is missing.
    """
    def __init__(self,root,forbidden_roots,*,spool_root,epoch):
        self.disk=AtomicSpool(root,tuple(forbidden_roots)+(spool_root,))
        self.epoch=epoch_ok(epoch)
    def _read(self,d):
        raw=self.disk._read(d,"ANCHOR")
        a=anchor_from(strict_json(raw))
        if canonical(asdict(a))!=raw or a.epoch!=self.epoch:
            raise ValueError("anchor integrity")
        return a
    def read(self):
        d=self.disk._open()
        try:
            fcntl.flock(d,fcntl.LOCK_SH|fcntl.LOCK_NB)
            return self._read(d)
        finally:
            os.close(d)
    def advance(self,raw,public,*,expected,bootstrap=False):
        d=self.disk._open()
        try:
            fcntl.flock(d,fcntl.LOCK_EX|fcntl.LOCK_NB)
            try:
                current=self._read(d)
            except FileNotFoundError:
                if bootstrap is not True or expected is not None or os.listdir(d):
                    raise ValueError("missing anchor; no automatic bootstrap")
                current=None
            if current!=expected or (current is not None and bootstrap):
                raise ValueError("anchor compare-and-swap")
            new=verify_candidate(raw,public,epoch=self.epoch,previous=current)
            tmp=self.disk._temp(d,canonical(asdict(new)))
            try:
                os.replace(tmp,"ANCHOR",src_dir_fd=d,dst_dir_fd=d)
                os.fsync(d)
            finally:
                try:os.unlink(tmp,dir_fd=d)
                except FileNotFoundError:pass
            if self._read(d)!=new:
                raise ValueError("anchor readback")
            return new
        finally:
            os.close(d)

def _aad(expected):
    if type(expected) is not Anchor:
        raise ValueError("trusted anchor required")
    return BACKUP+canonical(asdict(expected))

def _key(key):
    if not isinstance(key,bytes) or len(key)!=32:
        raise ValueError("separate AES-256 key required")
    return key

def encrypt_backup(raw,public,expected,key):
    verify_current(raw,public,expected)
    nonce=secrets.token_bytes(12)
    return BACKUP+nonce+AESGCM(_key(key)).encrypt(nonce,raw,_aad(expected))

def decrypt_backup(blob,public,expected,key):
    if not isinstance(blob,bytes) or not blob.startswith(BACKUP) or not len(BACKUP)+28<len(blob)<=MAX_BUNDLE+len(BACKUP)+28:
        raise ValueError("backup envelope")
    i=len(BACKUP)
    try:
        raw=AESGCM(_key(key)).decrypt(blob[i:i+12],blob[i+12:],_aad(expected))
    except InvalidTag as exc:
        raise ValueError("backup authentication denied") from exc
    verify_current(raw,public,expected)
    return raw

def restore_to(blob,public,expected,key,*,destination,forbidden_roots):
    """Restore only to a fresh private scratch directory, never in place."""
    raw=decrypt_backup(blob,public,expected,key)
    disk=AtomicSpool(destination,forbidden_roots)
    d=disk._open()
    try:
        fcntl.flock(d,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if os.listdir(d):
            raise ValueError("restore destination not empty")
        fd=os.open("snapshot.bundle",os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=d)
        try:
            os.fchmod(fd,0o600)
            with os.fdopen(fd,"wb",closefd=False) as f:
                f.write(raw);f.flush();os.fsync(fd)
        finally:
            os.close(fd)
        os.fsync(d)
        fd=os.open("snapshot.bundle",os.O_RDONLY|os.O_NOFOLLOW,dir_fd=d)
        try:
            import stat
            s=os.fstat(fd)
            if not stat.S_ISREG(s.st_mode) or s.st_uid!=os.geteuid() or stat.S_IMODE(s.st_mode)!=0o600 or s.st_nlink!=1:
                raise ValueError("restore boundary")
            with os.fdopen(fd,"rb",closefd=False) as f:
                saved=f.read(MAX_BUNDLE+1)
        finally:
            os.close(fd)
        if saved!=raw:
            raise ValueError("restore readback")
        return verify_current(saved,public,expected)
    finally:
        os.close(d)
