"""Fenced synthetic writer facade; no production paths or actual external custody.

Cooperating fixture processes share one nonblocking OS lock per local journal.
A new transition requires three equal, independently pinned starting states.
At most one local transition may be ahead; only recovery is allowed then.
Parent Store access or a privileged filesystem actor can bypass this facade.
"""
from contextlib import contextmanager
import fcntl
import os
import stat

import decision_outcome_provenance as p
import prospective_evidence as q
import custodian_ack_recovery as ack

def need(ok,code):
    p.need(ok,code)

class Writer:
    def __init__(self,local,client,ledger):
        remote=client.link.server.store
        need(len({local.path,remote.path,ledger.path})==3,"FENCE_STORES_NOT_DISTINCT")
        need(local.policy_sha==remote.policy_sha==ledger.policy_sha==client.policy_sha,"FENCE_SCOPE")
        self._local=local;self._client=client;self._ledger=ledger
        self._path=q.fixture_path(local.path)
        self._lockpath=self._path.parent/"writer.fence"

    @contextmanager
    def _exclusive(self):
        q.fixture_path(self._path)
        try:
            fd=os.open(self._lockpath,os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
        except OSError:
            raise p.Unqualified("FENCE_FILE_UNSAFE") from None
        try:
            s=os.fstat(fd)
            need(stat.S_ISREG(s.st_mode) and s.st_nlink==1 and s.st_uid==os.getuid()
                 and s.st_mode&0o077==0,"FENCE_FILE_UNSAFE")
            try:
                fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
            except BlockingIOError:
                raise p.Unqualified("WRITER_FENCE_BUSY") from None
            current=self._lockpath.lstat()
            need((s.st_dev,s.st_ino)==(current.st_dev,current.st_ino),"FENCE_FILE_REPLACED")
            yield
        finally:
            os.close(fd)

    def _before(self,external_receipt_tip):
        # Mandatory pin: never silently trust an unpinned receipt ledger.
        p.pin(external_receipt_tip)
        receipt=self._ledger.readback(external_receipt_tip)
        local=self._local.readback(verify_signatures=True)
        n=local["anchor"]["journal_count"]
        need(n==receipt["receipt_count"],"UNCONFIRMED_LOCAL_TRANSITION_RECOVER_ONLY")
        pin=receipt["confirmed_anchor_sha256"]
        need(local["anchor_sha256"]==pin,"LOCAL_FENCE_DIVERGENCE")
        remote=self._client.check_current(pin)
        need(remote["anchor"]["journal_count"]==n,"REMOTE_FENCE_COUNT")
        return receipt

    def _transition(self,external_receipt_tip,kind,value):
        with self._exclusive():
            before=self._before(external_receipt_tip)
            pin=before["confirmed_anchor_sha256"]
            if kind=="ISSUE":
                local=self._local.issue(pin,value)
            elif kind=="ACCEPT":
                local=self._local.accept(pin,value)
            elif kind=="CANCEL":
                local=self._local.cancel(pin,value)
            else:
                raise p.Unqualified("FENCE_OPERATION")
            # A failure here deliberately leaves exactly one local extension.
            # Do not return a challenge or invoke a new transition until recovery.
            result=ack.recover(self._local,self._client,self._ledger,external_receipt_tip)
            after=result["receipt"]
            need(after["receipt_count"]==before["receipt_count"]+1 and
                 after["confirmed_anchor_sha256"]==local["anchor_sha256"],"FENCE_CONFIRMATION")
            return {**result,"pending":local["pending"],"state":local["state"],
                    "next_external_receipt_tip":after["receipt_tip_sha256"],
                    "external_tip_retention_required":True}

    def issue(self,external_receipt_tip,issued_clock):
        return self._transition(external_receipt_tip,"ISSUE",issued_clock)

    def accept(self,external_receipt_tip,proof_raw):
        return self._transition(external_receipt_tip,"ACCEPT",proof_raw)

    def cancel(self,external_receipt_tip,reason):
        return self._transition(external_receipt_tip,"CANCEL",reason)

    def recover(self,external_receipt_tip):
        p.pin(external_receipt_tip)
        with self._exclusive():
            result=ack.recover(self._local,self._client,self._ledger,external_receipt_tip)
            local=self._local.readback(result["receipt"]["confirmed_anchor_sha256"],verify_signatures=True)
            return {**result,"pending":local["pending"],"state":local["state"],
                    "next_external_receipt_tip":result["receipt"]["receipt_tip_sha256"],
                    "external_tip_retention_required":True}
