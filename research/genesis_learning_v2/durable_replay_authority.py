"""Durable anti-replay authority laboratory (synthetic-only).

A local SQLite stand-in for a separately administered monotonic authority.
No production paths, network service, real keys, clock changes or registry.
A caller MUST supply the current independently retained anchor digest for
every mutation. Local readback is untrusted until compared to that anchor.
"""
import copy
import os
from pathlib import Path
import secrets
import sqlite3

import decision_outcome_provenance as p
import prospective_evidence as q
import trusted_clock_attestation as a

VERSION="GENESIS_DURABLE_REPLAY_AUTHORITY_V1"
MAX_ROWS=512
MAX_BODY=32768
MAX_PROOF=24576
MAX_DB=16*1024*1024
MAX_PENDING_MS=120000
CANCEL_REASONS=("EXPIRED","OPERATOR_CANCEL","CLOCK_EPOCH_CHANGED","RECOVERY_HOLD")
DDL="""CREATE TABLE metadata (id INTEGER PRIMARY KEY CHECK(id=1), schema TEXT NOT NULL, policy_sha256 TEXT NOT NULL);
CREATE TABLE journal (seq INTEGER PRIMARY KEY, sha256 TEXT NOT NULL UNIQUE, body BLOB NOT NULL);
CREATE TRIGGER journal_no_update BEFORE UPDATE ON journal BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER journal_no_delete BEFORE DELETE ON journal BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER metadata_no_update BEFORE UPDATE ON metadata BEGIN SELECT RAISE(ABORT,'frozen'); END;
CREATE TRIGGER metadata_no_delete BEFORE DELETE ON metadata BEGIN SELECT RAISE(ABORT,'frozen'); END;"""

def need(ok,code):
    p.need(ok,code)

def hex_bytes(value,n):
    need(type(value) is str and len(value)==2*n,"PROOF_BYTES")
    try:
        raw=bytes.fromhex(value)
    except ValueError:
        raise p.Unqualified("PROOF_BYTES") from None
    need(raw.hex()==value and len(raw)==n,"PROOF_ENCODING")
    return raw

def proof_parts(proof):
    p.fields(proof,"request samples target claim signature public_der expected verification_clock")
    rows=proof["samples"]
    need(type(rows) is list and 2<=len(rows)<=a.MAX_WITNESSES,"PROOF_WITNESS_COUNT")
    samples=[]
    for row in rows:
        p.fields(row,"claim signature public_der sent received")
        samples.append({**row,"signature":hex_bytes(row["signature"],64),
                        "public_der":hex_bytes(row["public_der"],44)})
    return samples,hex_bytes(proof["signature"],64),hex_bytes(proof["public_der"],44)

def proof_decode(raw):
    proof=q.strict_json(raw,MAX_PROOF)
    need(q.wire(proof)==raw,"PROOF_CANONICAL")
    proof_parts(proof)
    return proof

def same(x,y):
    return q.wire(x)==q.wire(y)

def make_anchor(policy_sha,n,tip,state,pending):
    return {"schema":VERSION,"policy_sha256":policy_sha,"journal_count":n,
            "journal_tip_sha256":tip,"state_sha256":p.digest(state),
            "pending_request_sha256":p.digest(pending["request"]) if pending else p.ZERO}

def initial_anchor(policy,policy_sha):
    a.policy_check(policy,policy_sha)
    state=a.initial_state(policy_sha,policy["campaign_id"])
    return make_anchor(policy_sha,0,p.ZERO,state,None)

class Store:
    def __init__(self,path,policy,policy_sha,create=False):
        a.policy_check(policy,policy_sha)
        self.policy=copy.deepcopy(policy);self.policy_sha=policy_sha
        self.path=q.fixture_path(path,create)
        if not create:
            need(self.path.stat().st_size<=MAX_DB,"AUTHORITY_DB_LIMIT")
        if create:
            fd=os.open(self.path,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600)
            os.close(fd)
        self.db=sqlite3.connect(self.path.as_uri()+"?mode=rw",uri=True,isolation_level=None,timeout=0.5)
        try:
            need(self.db.execute("PRAGMA journal_mode=DELETE").fetchone()[0].lower()=="delete","JOURNAL_MODE")
            self.db.execute("PRAGMA synchronous=EXTRA")
            need(self.db.execute("PRAGMA synchronous").fetchone()[0]==3,"DURABILITY_MODE")
            self.db.execute("PRAGMA trusted_schema=OFF")
            page=self.db.execute("PRAGMA page_size").fetchone()[0]
            need(self.db.execute("PRAGMA max_page_count="+str(MAX_DB//page)).fetchone()[0]<=MAX_DB//page,"AUTHORITY_DB_LIMIT")
            if create:
                self.db.executescript("BEGIN IMMEDIATE;\n"+DDL)
                self.db.execute("INSERT INTO metadata VALUES (1,?,?)",(VERSION,self.policy_sha))
                self.db.execute("COMMIT")
                fd=os.open(self.path.parent,os.O_RDONLY|os.O_DIRECTORY)
                try:os.fsync(fd)
                finally:os.close(fd)
            need(self.db.execute("PRAGMA quick_check").fetchall()==[("ok",)],"DB_INTEGRITY")
            self.readback()
        except BaseException:
            self.db.close();raise

    def close(self):
        self.db.close()

    def __enter__(self):
        return self

    def __exit__(self,*_):
        self.close()

    def schema_check(self):
        actual={s.strip().rstrip(";") for (s,) in self.db.execute(
            "SELECT sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'") if type(s) is str}
        expected={s.strip().rstrip(";") for s in DDL.splitlines() if s.strip()}
        need(actual==expected,"AUTHORITY_SCHEMA_DRIFT")
        need(self.db.execute("SELECT id,schema,policy_sha256 FROM metadata").fetchall()==[(1,VERSION,self.policy_sha)],"AUTHORITY_META_PIN")
        need(self.path.stat().st_size<=MAX_DB,"AUTHORITY_DB_LIMIT")

    def _verify_proof(self,state,pending,proof):
        need(same(proof["request"],pending["request"]),"PENDING_REQUEST_BINDING")
        epoch=pending["request"]["epoch"]
        samples,sig,pub=proof_parts(proof)
        issued=pending["issued_clock"]
        for s in samples:
            a.ordered(issued,s["sent"],epoch,MAX_PENDING_MS)
        a.ordered(issued,proof["verification_clock"],epoch,MAX_PENDING_MS)
        return a.transition(self.policy,self.policy_sha,state,p.digest(state),
            pending["request"],samples,proof["target"],proof["claim"],sig,pub,
            proof["expected"],proof["verification_clock"])

    def _scan(self,verify_signatures=False):
        self.schema_check()
        state=a.initial_state(self.policy_sha,self.policy["campaign_id"])
        pending=None;used=set();n=0;tip=p.ZERO;accepted=cancelled=0
        sizes=self.db.execute("SELECT count(*),coalesce(max(length(body)),0) FROM journal").fetchone()
        need(sizes[0]<=MAX_ROWS and sizes[1]<=MAX_BODY,"AUTHORITY_ROW_OR_BODY_LIMIT")
        for seq,h,body in self.db.execute("SELECT seq,sha256,body FROM journal ORDER BY seq"):
            need(seq==n+1 and n<MAX_ROWS,"AUTHORITY_SEQUENCE")
            e=q.strict_json(body,MAX_BODY)
            p.fields(e,"schema policy_sha256 sequence previous_sha256 kind payload")
            need(q.wire(e)==body and q.sha(body)==h,"AUTHORITY_HASH")
            need(e["schema"]==VERSION and e["policy_sha256"]==self.policy_sha
                 and type(e["sequence"]) is int and e["sequence"]==seq
                 and e["previous_sha256"]==tip,"AUTHORITY_CHAIN")
            pl=e["payload"]
            if e["kind"]=="ISSUE":
                p.fields(pl,"request issued_clock")
                need(pending is None,"PENDING_ALREADY_ISSUED")
                req=pl["request"]
                a.request_check(req,self.policy,self.policy_sha,state,p.digest(state))
                a.local_clock(pl["issued_clock"],req["epoch"])
                need(req["challenge"] not in used,"CHALLENGE_EVER_REUSED")
                used.add(req["challenge"]);pending=pl
            elif e["kind"]=="CANCEL":
                p.fields(pl,"request_sha256 reason")
                need(pending is not None and pl["request_sha256"]==p.digest(pending["request"]),"CANCEL_BINDING")
                need(pl["reason"] in CANCEL_REASONS,"CANCEL_REASON")
                pending=None;cancelled+=1
            elif e["kind"]=="ACCEPT":
                p.fields(pl,"proof next_state")
                need(pending is not None,"ACCEPT_WITHOUT_ISSUE")
                proof=proof_decode(q.wire(pl["proof"]))
                need(same(proof["request"],pending["request"]),"PENDING_REQUEST_BINDING")
                req=pending["request"];claim=proof["claim"];exp=proof["expected"]
                p.fields(exp,"event_count tip_sha256 source_manifest_sha256")
                a.integer(exp["event_count"],state["event_count"]+1,a.MAX_CHECKPOINT_EVENTS)
                p.pin(exp["source_manifest_sha256"]);p.pin(exp["tip_sha256"])
                need(exp["tip_sha256"] not in (p.ZERO,state["checkpoint_tip_sha256"]),"CHECKPOINT_TIP_REUSE")
                expected_state={**state,"sequence":req["sequence"],"event_count":exp["event_count"],
                    "checkpoint_tip_sha256":exp["tip_sha256"],"last_claim_sha256":p.digest(claim),
                    "last_challenge":req["challenge"]}
                need(same(pl["next_state"],expected_state),"AUTHORITY_STATE_TRANSITION")
                a.state_check(expected_state,p.digest(expected_state),self.policy,self.policy_sha)
                if verify_signatures:
                    result=self._verify_proof(state,pending,proof)
                    need(same(result["next_state"],expected_state),"REPLAY_STATE_TRANSITION")
                state=expected_state;pending=None;accepted+=1
            else:
                raise p.Unqualified("AUTHORITY_EVENT_KIND")
            n=seq;tip=h
        anchor=make_anchor(self.policy_sha,n,tip,state,pending)
        return {"anchor":anchor,"anchor_sha256":p.digest(anchor),"state":state,"pending":pending,
                "accepted":accepted,"cancelled":cancelled,"used":used}

    def _check_pin(self,snapshot,expected_anchor_sha):
        need(snapshot["anchor_sha256"]==p.pin(expected_anchor_sha),"EXTERNAL_ANCHOR_MISMATCH")

    def _report(self,snapshot):
        return {k:snapshot[k] for k in ("anchor","anchor_sha256","state","pending","accepted","cancelled")} | {
            "authority_status":"LOCAL_FIXTURE_ONLY","external_latest_anchor_required":True,
            "trusted_clock_verified":False,"source_truth_verified":False,
            "real_data_verdict":"DATA_NOT_QUALIFIED","execution_authority":"NONE",
            "production_authorized":False}

    def readback(self,expected_anchor_sha=None,verify_signatures=False):
        # Snapshot consistency for all journal rows, never a mixed read.
        self.db.execute("BEGIN")
        try:
            s=self._scan(verify_signatures=verify_signatures)
            if expected_anchor_sha is not None:self._check_pin(s,expected_anchor_sha)
            self.db.execute("COMMIT")
            return self._report(s)
        except BaseException:
            if self.db.in_transaction:self.db.execute("ROLLBACK")
            raise

    def _append(self,s,kind,payload):
        n=s["anchor"]["journal_count"]+1
        need(n<=MAX_ROWS,"AUTHORITY_ROW_LIMIT")
        e={"schema":VERSION,"policy_sha256":self.policy_sha,"sequence":n,
            "previous_sha256":s["anchor"]["journal_tip_sha256"],"kind":kind,"payload":payload}
        body=q.wire(e)
        need(len(body)<=MAX_BODY,"AUTHORITY_BODY_LIMIT")
        q.strict_json(body,MAX_BODY)
        self.db.execute("INSERT INTO journal VALUES (?,?,?)",(n,q.sha(body),body))

    def _mutate(self,expected_anchor_sha,operation):
        self.db.execute("BEGIN IMMEDIATE")
        try:
            s=self._scan()
            self._check_pin(s,expected_anchor_sha)
            operation(s)
            new=self._scan()
            self.db.execute("COMMIT")
            return self._report(new)
        except BaseException:
            if self.db.in_transaction:self.db.execute("ROLLBACK")
            raise

    def issue(self,expected_anchor_sha,issued_clock):
        """Durably issue a random challenge before it can be transmitted."""
        def operation(s):
            need(s["pending"] is None,"PENDING_ALREADY_ISSUED")
            need(s["anchor"]["journal_count"]+2<=MAX_ROWS,"ISSUE_TERMINAL_ROW_BUDGET")
            q.check_clock(issued_clock)
            challenge=secrets.token_hex(32)
            need(challenge not in s["used"] and challenge!=p.ZERO,"CHALLENGE_EVER_REUSED")
            state=s["state"]
            req={"schema":a.VERSION,"policy_sha256":self.policy_sha,"campaign_id":self.policy["campaign_id"],
                 "sequence":state["sequence"]+1,"previous_state_sha256":p.digest(state),
                 "challenge":challenge,"epoch":issued_clock["epoch"]}
            a.request_check(req,self.policy,self.policy_sha,state,p.digest(state))
            self._append(s,"ISSUE",{"request":req,"issued_clock":issued_clock})
        return self._mutate(expected_anchor_sha,operation)

    def accept(self,expected_anchor_sha,proof_raw):
        """Verify signed proof and consume the pending challenge atomically."""
        proof=proof_decode(proof_raw)
        def operation(s):
            need(s["pending"] is not None,"NO_PENDING_REQUEST")
            result=self._verify_proof(s["state"],s["pending"],proof)
            self._append(s,"ACCEPT",{"proof":proof,"next_state":result["next_state"]})
        return self._mutate(expected_anchor_sha,operation)

    def cancel(self,expected_anchor_sha,reason):
        """Explicit abandonment. Old challenge remains permanently consumed."""
        need(reason in CANCEL_REASONS,"CANCEL_REASON")
        def operation(s):
            need(s["pending"] is not None,"NO_PENDING_REQUEST")
            self._append(s,"CANCEL",{"request_sha256":p.digest(s["pending"]["request"]),"reason":reason})
        return self._mutate(expected_anchor_sha,operation)
