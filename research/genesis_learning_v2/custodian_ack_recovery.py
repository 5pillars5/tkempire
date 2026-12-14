"""Synthetic durable acknowledgement receipt ledger.

Third, separate temporary SQLite store. No real custodian, external network,
keys, or production integration. An independently retained ledger tip remains
necessary to detect rollback of the receipt ledger itself.
"""
import os
import sqlite3

import decision_outcome_provenance as p
import prospective_evidence as q
import durable_replay_authority as d
import independent_custodian as c

VERSION="GENESIS_CUSTODIAN_ACK_RECOVERY_V1"
DDL="""CREATE TABLE metadata (id INTEGER PRIMARY KEY CHECK(id=1), schema TEXT NOT NULL, policy_sha256 TEXT NOT NULL, initial_anchor TEXT NOT NULL);
CREATE TABLE receipts (seq INTEGER PRIMARY KEY, sha256 TEXT NOT NULL UNIQUE, body BLOB NOT NULL);
CREATE TRIGGER receipts_no_update BEFORE UPDATE ON receipts BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER receipts_no_delete BEFORE DELETE ON receipts BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER metadata_no_update BEFORE UPDATE ON metadata BEGIN SELECT RAISE(ABORT,'frozen'); END;
CREATE TRIGGER metadata_no_delete BEFORE DELETE ON metadata BEGIN SELECT RAISE(ABORT,'frozen'); END;"""
MAX_BODY=4096

def need(ok,code):
    p.need(ok,code)

class ReceiptLedger:
    def __init__(self,path,policy,policy_sha,create=False):
        self.policy_sha=p.pin(policy_sha)
        self.initial=p.digest(d.initial_anchor(policy,policy_sha))
        self.path=q.fixture_path(path,create)
        if not create:need(self.path.stat().st_size<=d.MAX_DB,"ACK_DB_CAP")
        if create:
            fd=os.open(self.path,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600)
            os.close(fd)
        self.db=sqlite3.connect(self.path.as_uri()+"?mode=rw",uri=True,isolation_level=None,timeout=0.5)
        try:
            need(self.db.execute("PRAGMA journal_mode=DELETE").fetchone()[0].lower()=="delete","ACK_JOURNAL_MODE")
            self.db.execute("PRAGMA synchronous=EXTRA")
            need(self.db.execute("PRAGMA synchronous").fetchone()[0]==3,"ACK_SYNC_MODE")
            self.db.execute("PRAGMA trusted_schema=OFF")
            page=self.db.execute("PRAGMA page_size").fetchone()[0]
            need(self.db.execute("PRAGMA max_page_count="+str(d.MAX_DB//page)).fetchone()[0]<=d.MAX_DB//page,"ACK_DB_CAP")
            if create:
                self.db.executescript("BEGIN IMMEDIATE;\n"+DDL)
                self.db.execute("INSERT INTO metadata VALUES (1,?,?,?)",(VERSION,self.policy_sha,self.initial))
                self.db.execute("COMMIT")
                fd=os.open(self.path.parent,os.O_RDONLY|os.O_DIRECTORY)
                try:os.fsync(fd)
                finally:os.close(fd)
            need(self.db.execute("PRAGMA quick_check").fetchall()==[("ok",)],"ACK_DB_INTEGRITY")
            self.readback()
        except BaseException:
            self.db.close();raise
    def close(self):
        self.db.close()
    def __enter__(self):
        return self
    def __exit__(self,*_):
        self.close()
    def _scan(self):
        actual={s.strip().rstrip(";") for (s,) in self.db.execute(
            "SELECT sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'") if type(s) is str}
        expected={s.strip().rstrip(";") for s in DDL.splitlines() if s.strip()}
        need(actual==expected,"ACK_SCHEMA_DRIFT")
        need(self.db.execute("SELECT id,schema,policy_sha256,initial_anchor FROM metadata").fetchall()==
             [(1,VERSION,self.policy_sha,self.initial)],"ACK_META_PIN")
        need(self.path.stat().st_size<=d.MAX_DB,"ACK_DB_CAP")
        count,size=self.db.execute("SELECT count(*),coalesce(max(length(body)),0) FROM receipts").fetchone()
        need(count<=d.MAX_ROWS and size<=MAX_BODY,"ACK_RESOURCE_CAP")
        n=0;tip=p.ZERO;anchor=self.initial;last_op=None
        for seq,h,body in self.db.execute("SELECT seq,sha256,body FROM receipts ORDER BY seq"):
            e=q.strict_json(body,MAX_BODY)
            p.fields(e,"schema policy_sha256 sequence previous_receipt_sha256 previous_anchor_sha256 confirmed_anchor_sha256 operation_id")
            need(seq==n+1 and type(e["sequence"]) is int and e["sequence"]==seq,"ACK_SEQUENCE")
            need(e["schema"]==VERSION and e["policy_sha256"]==self.policy_sha,"ACK_SCOPE")
            need(q.wire(e)==body and q.sha(body)==h and e["previous_receipt_sha256"]==tip,"ACK_HASH")
            need(e["previous_anchor_sha256"]==anchor and p.pin(e["confirmed_anchor_sha256"])!=anchor,"ACK_PREDECESSOR")
            last_op=p.pin(e["operation_id"]);anchor=e["confirmed_anchor_sha256"]
            n=seq;tip=h
        return {"schema":VERSION,"policy_sha256":self.policy_sha,"receipt_count":n,
                "receipt_tip_sha256":tip,"confirmed_anchor_sha256":anchor,"last_operation_id":last_op}
    def readback(self,expected_tip=None):
        self.db.execute("BEGIN")
        try:
            r=self._scan()
            if expected_tip is not None:need(r["receipt_tip_sha256"]==p.pin(expected_tip),"ACK_EXTERNAL_TIP_MISMATCH")
            self.db.execute("COMMIT");return r
        except BaseException:
            if self.db.in_transaction:self.db.execute("ROLLBACK")
            raise
    def _insert(self,seq,h,body):
        self.db.execute("INSERT INTO receipts VALUES (?,?,?)",(seq,h,body))
    def _persist_verified(self,prior,op,result):
        """Internal only: caller must obtain result from authenticated reconciliation."""
        c.validate_operation(op,self.policy_sha)
        need(result["status"] in ("COMMITTED","ALREADY_COMMITTED")
             and result["operation_id"]==op["operation_id"]
             and result["confirmed_anchor_sha256"]==op["next_anchor_sha256"],"ACK_RESULT_BINDING")
        self.db.execute("BEGIN IMMEDIATE")
        try:
            current=self._scan()
            # Exact retry may have been recorded by a competing client already.
            if current["receipt_count"]==prior["receipt_count"]+1:
                row=self.db.execute("SELECT body FROM receipts WHERE seq=?",(current["receipt_count"],)).fetchone()
                old=q.strict_json(row[0],MAX_BODY)
                need(old["previous_receipt_sha256"]==prior["receipt_tip_sha256"]
                     and old["previous_anchor_sha256"]==prior["confirmed_anchor_sha256"]
                     and current["last_operation_id"]==op["operation_id"]
                     and current["confirmed_anchor_sha256"]==op["next_anchor_sha256"],"ACK_CAS_CONFLICT")
            else:
                need(q.wire(current)==q.wire(prior),"ACK_CAS_CONFLICT")
                seq=current["receipt_count"]+1
                need(seq<=d.MAX_ROWS and op["event"]["sequence"]==seq
                     and op["previous_anchor_sha256"]==current["confirmed_anchor_sha256"],"ACK_SEQUENCE_OR_PREDECESSOR")
                e={"schema":VERSION,"policy_sha256":self.policy_sha,"sequence":seq,
                   "previous_receipt_sha256":current["receipt_tip_sha256"],
                   "previous_anchor_sha256":op["previous_anchor_sha256"],
                   "confirmed_anchor_sha256":op["next_anchor_sha256"],"operation_id":op["operation_id"]}
                body=q.wire(e);need(len(body)<=MAX_BODY,"ACK_BODY_CAP")
                self._insert(seq,q.sha(body),body)
                current=self._scan()
            self.db.execute("COMMIT");return current
        except BaseException:
            if self.db.in_transaction:self.db.execute("ROLLBACK")
            raise

def recover(local,client,ledger,expected_receipt_tip=None):
    """Recover exactly one committed local transition; do not mint new events.

    This fixture orchestrator cannot prevent callers bypassing it through
    the parent Store. A fresh external pin and remote/local equality are
    checked before returning. Real external durability is not established.
    """
    remote=client.link.server.store
    need(len({local.path,remote.path,ledger.path})==3,"FIXTURE_STORES_NOT_DISTINCT")
    need(local.policy_sha==remote.policy_sha==ledger.policy_sha==client.policy_sha,"RECOVERY_SCOPE")
    before=ledger.readback(expected_receipt_tip)
    local_snapshot=local.readback(verify_signatures=True)
    n=local_snapshot["anchor"]["journal_count"]
    prior=before["confirmed_anchor_sha256"]
    if n==before["receipt_count"]:
        need(local_snapshot["anchor_sha256"]==prior,"LOCAL_ACK_DIVERGENCE")
        client.check_current(prior)
        after=before;status="ALREADY_CONFIRMED"
    else:
        need(n==before["receipt_count"]+1,"LOCAL_ACK_SEQUENCE")
        op=c.prepare(local,prior)
        result=client.reconcile(local,prior)
        after=ledger._persist_verified(before,op,result);status=result["status"]
    local.readback(after["confirmed_anchor_sha256"],verify_signatures=True)
    client.check_current(after["confirmed_anchor_sha256"])
    ledger.readback(after["receipt_tip_sha256"])
    return {"status":status,"receipt":after,"external_custody_simulated":True,
            "durable_pin_store_fixture_only":True,"real_data_verdict":"DATA_NOT_QUALIFIED",
            "execution_authority":"NONE","production_authorized":False}
