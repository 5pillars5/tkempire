"""Independent custodian communication lab. No sockets or real authorities.

Separate temporary SQLite journals, deterministic operation identities and
authenticated synthetic transport envelopes. HMAC keys are fixture-only:
shared-key authentication is NOT independent operator identity. Latest
external anchor retention, durable remote service and real TLS remain gates.
"""
import hashlib
import hmac
import secrets
import tempfile
from pathlib import Path

import decision_outcome_provenance as p
import prospective_evidence as q
import durable_replay_authority as d

VERSION="GENESIS_INDEPENDENT_CUSTODIAN_V1"
MAX_REQUEST=65536
MAX_RESPONSE=8192
FAULTS=("NONE","DROP_BEFORE","DROP_AFTER","PARTITION","TAMPER","REPLAY_RESPONSE")

class LinkUnavailable(Exception):
    pass

def need(ok,code):
    p.need(ok,code)

def anchor_pin(s):
    return p.digest(s["anchor"])

def fixture_key(key):
    need(type(key) is bytes and len(key)==32,"FIXTURE_KEY")
    return key

def auth(domain,body,key):
    return hmac.new(fixture_key(key),("GENESIS:"+VERSION+":"+domain+"\n").encode()+q.wire(body),hashlib.sha256).hexdigest()

def envelope(domain,body,key):
    return {"body":body,"mac":auth(domain,body,key)}

def open_envelope(domain,raw,key,cap):
    obj=q.strict_json(raw,cap)
    p.fields(obj,"body mac")
    need(q.wire(obj)==raw,"ENVELOPE_CANONICAL")
    need(hmac.compare_digest(p.pin(obj["mac"]),auth(domain,obj["body"],key)),"TRANSPORT_AUTH")
    return obj["body"]

def prefix_snapshot(store,n):
    """Reconstruct independently in a private temporary fixture, not a local tip claim."""
    need(type(n) is int and 0<=n<=d.MAX_ROWS,"PREFIX_COUNT")
    rows=store.db.execute("SELECT seq,sha256,body FROM journal WHERE seq<=? ORDER BY seq",(n,)).fetchall()
    need(len(rows)==n and all(type(r[2]) is bytes and len(r[2])<=d.MAX_BODY for r in rows),"PREFIX_ROWS")
    with tempfile.TemporaryDirectory(prefix=q.FIXTURE_PREFIX) as td:
        with d.Store(Path(td)/"evidence.sqlite3",store.policy,store.policy_sha,create=True) as replay:
            replay.db.execute("BEGIN IMMEDIATE")
            try:
                replay.db.executemany("INSERT INTO journal VALUES (?,?,?)",rows)
                result=replay._scan(verify_signatures=True)
                replay.db.execute("COMMIT")
                return result
            except BaseException:
                if replay.db.in_transaction:replay.db.execute("ROLLBACK")
                raise

def operation(old,new,row,policy_sha):
    fields={"schema":VERSION,"policy_sha256":p.pin(policy_sha),"previous_anchor_sha256":p.pin(old),
            "next_anchor_sha256":p.pin(new),"event":row}
    return {**fields,"operation_id":p.digest(fields)}

def validate_operation(op,policy_sha):
    p.fields(op,"schema policy_sha256 previous_anchor_sha256 next_anchor_sha256 event operation_id")
    need(op["schema"]==VERSION and op["policy_sha256"]==policy_sha,"OPERATION_SCOPE")
    p.pin(op["previous_anchor_sha256"]);p.pin(op["next_anchor_sha256"])
    need(op["previous_anchor_sha256"]!=op["next_anchor_sha256"],"ANCHOR_NO_ADVANCE")
    need(p.pin(op["operation_id"])==p.digest({k:v for k,v in op.items() if k!="operation_id"}),"OPERATION_ID")
    e=op["event"]
    p.fields(e,"schema policy_sha256 sequence previous_sha256 kind payload")
    need(e["schema"]==d.VERSION and e["policy_sha256"]==policy_sha,"EVENT_SCOPE")
    need(type(e["sequence"]) is int and 1<=e["sequence"]<=d.MAX_ROWS,"EVENT_SEQUENCE")
    p.pin(e["previous_sha256"])
    need(e["kind"] in ("ISSUE","ACCEPT","CANCEL"),"EVENT_KIND")
    body=q.wire(e);need(len(body)<=d.MAX_BODY,"EVENT_LIMIT")
    return e["sequence"],q.sha(body),body

def prepare(local,latest_external_pin):
    """Only one local committed event may be ahead; rebuild same intent on reopen."""
    p.pin(latest_external_pin)
    local.db.execute("BEGIN")
    try:
        s=local._scan(verify_signatures=True)
        n=s["anchor"]["journal_count"]
        need(n>=1,"NO_LOCAL_TRANSITION")
        prior=prefix_snapshot(local,n-1)
        need(anchor_pin(prior)==latest_external_pin,"LOCAL_PREFIX_EXTERNAL_MISMATCH")
        seq,h,body=local.db.execute("SELECT seq,sha256,body FROM journal WHERE seq=?",(n,)).fetchone()
        need(seq==n and q.sha(body)==h,"LOCAL_EVENT_HASH")
        op=operation(latest_external_pin,anchor_pin(s),q.strict_json(body,d.MAX_BODY),local.policy_sha)
        validate_operation(op,local.policy_sha)
        local.db.execute("COMMIT")
        return op
    except BaseException:
        if local.db.in_transaction:local.db.execute("ROLLBACK")
        raise

class Custodian:
    """Synthetic remote authority. Its own journal is separate from the writer.

    The exact operation identity is derived from the immutable event plus
    predecessor/successor pins; the journal is the durable idempotency record.
    Only the immediately current operation can be acknowledged as current.
    """
    def __init__(self,store,key):
        self.store=store;self.key=fixture_key(key)

    def _cas(self,op):
        seq,h,body=validate_operation(op,self.store.policy_sha)
        db=self.store.db
        db.execute("BEGIN IMMEDIATE")
        try:
            current=self.store._scan(verify_signatures=True)
            n=current["anchor"]["journal_count"];pin=anchor_pin(current)
            if n==seq and pin==op["next_anchor_sha256"]:
                row=db.execute("SELECT sha256,body FROM journal WHERE seq=?",(seq,)).fetchone()
                need(row==(h,body),"IDEMPOTENCY_BODY_MISMATCH")
                prior=prefix_snapshot(self.store,seq-1)
                need(anchor_pin(prior)==op["previous_anchor_sha256"],"IDEMPOTENCY_PREDECESSOR")
                status="ALREADY_COMMITTED"
            elif n+1==seq and pin==op["previous_anchor_sha256"]:
                db.execute("INSERT INTO journal VALUES (?,?,?)",(seq,h,body))
                current=self.store._scan(verify_signatures=True)
                need(anchor_pin(current)==op["next_anchor_sha256"],"CAS_SUCCESSOR_MISMATCH")
                status="COMMITTED"
            else:
                raise p.Unqualified("CAS_CONFLICT_OR_ADVANCED")
            db.execute("COMMIT")
            return {"status":status,"operation_id":op["operation_id"],
                    "anchor":current["anchor"],"anchor_sha256":anchor_pin(current)}
        except BaseException:
            if db.in_transaction:db.execute("ROLLBACK")
            raise

    def dispatch(self,raw):
        request=open_envelope("REQUEST",raw,self.key,MAX_REQUEST)
        p.fields(request,"schema nonce method policy_sha256 operation")
        need(request["schema"]==VERSION and request["policy_sha256"]==self.store.policy_sha,"REQUEST_SCOPE")
        nonce=p.pin(request["nonce"]);need(nonce!=p.ZERO,"REQUEST_NONCE")
        if request["method"]=="READ":
            need(request["operation"] is None,"READ_PAYLOAD")
            r=self.store.readback(verify_signatures=True)
            body={"status":"READ","operation_id":None,"anchor":r["anchor"],"anchor_sha256":r["anchor_sha256"]}
        elif request["method"]=="CAS":
            body=self._cas(request["operation"])
        else:raise p.Unqualified("REQUEST_METHOD")
        return q.wire(envelope("RESPONSE",{"schema":VERSION,"nonce":nonce,
              "request_sha256":p.digest(request),**body},self.key))

class SyntheticLink:
    def __init__(self,server):
        self.server=server;self.previous_response=None;self.fault="NONE"
    def exchange(self,raw):
        need(self.fault in FAULTS,"FAULT")
        if self.fault in ("PARTITION","DROP_BEFORE"):raise LinkUnavailable(self.fault)
        if self.fault=="REPLAY_RESPONSE":
            need(self.previous_response is not None,"NO_REPLAY_RESPONSE")
            return self.previous_response
        response=self.server.dispatch(raw)
        if self.fault=="DROP_AFTER":raise LinkUnavailable("COMMIT_MAY_HAVE_SUCCEEDED")
        if self.fault=="TAMPER":
            obj=q.strict_json(response,MAX_RESPONSE);obj["body"]["anchor_sha256"]=p.ZERO
            return q.wire(obj)
        self.previous_response=response
        return response

class Client:
    """No new local transition until prior operation is externally confirmed.

    The caller retains the latest external anchor outside local and remote
    fixture DBs. Restoring both that anchor and the DBs defeats this model.
    """
    def __init__(self,policy_sha,key,link):
        self.policy_sha=p.pin(policy_sha);self.key=fixture_key(key);self.link=link
    def _call(self,method,op):
        req={"schema":VERSION,"nonce":secrets.token_hex(32),"method":method,
             "policy_sha256":self.policy_sha,"operation":op}
        raw=q.wire(envelope("REQUEST",req,self.key))
        need(len(raw)<=MAX_REQUEST,"REQUEST_LIMIT")
        r=open_envelope("RESPONSE",self.link.exchange(raw),self.key,MAX_RESPONSE)
        p.fields(r,"schema nonce request_sha256 status operation_id anchor anchor_sha256")
        need(r["schema"]==VERSION and r["nonce"]==req["nonce"]
             and r["request_sha256"]==p.digest(req),"RESPONSE_BINDING")
        p.fields(r["anchor"],"schema policy_sha256 journal_count journal_tip_sha256 state_sha256 pending_request_sha256")
        need(r["anchor"]["schema"]==d.VERSION and r["anchor"]["policy_sha256"]==self.policy_sha
             and p.digest(r["anchor"])==r["anchor_sha256"],"RESPONSE_ANCHOR")
        if method=="READ":
            need(r["status"]=="READ" and r["operation_id"] is None,"READ_RESPONSE")
        else:
            need(r["status"] in ("COMMITTED","ALREADY_COMMITTED")
                 and r["operation_id"]==op["operation_id"]
                 and r["anchor_sha256"]==op["next_anchor_sha256"],"CAS_RESPONSE")
        return r
    def check_current(self,expected_external_pin):
        r=self._call("READ",None)
        need(r["anchor_sha256"]==p.pin(expected_external_pin),"REMOTE_ROLLBACK_OR_DIVERGENCE")
        return r
    def reconcile(self,local,latest_external_pin):
        op=prepare(local,latest_external_pin)
        remote=self._call("READ",None)
        need(remote["anchor_sha256"] in (op["previous_anchor_sha256"],op["next_anchor_sha256"]),"REMOTE_ROLLBACK_OR_DIVERGENCE")
        # Do not infer acknowledgement from a matching READ alone; obtain a
        # nonce-bound exact-operation acknowledgement, including on retry.
        r=self._call("CAS",op)
        local.readback(r["anchor_sha256"],verify_signatures=True)
        return {"status":r["status"],"operation_id":op["operation_id"],
                "confirmed_anchor_sha256":r["anchor_sha256"],
                "external_custody_simulated":True,"trusted_clock_verified":False,
                "real_data_verdict":"DATA_NOT_QUALIFIED","execution_authority":"NONE",
                "production_authorized":False}
