"""Genesis prospective evidence v1: synthetic-only acquisition and recovery lab.

No sockets, HTTP, credentials, engine imports, trading, deployment, scheduling
or production paths. Synthetic feed sequence is NOT a venue API guarantee.
Local SQLite durability is not external time/source authentication.
"""
import base64
from collections import Counter
from decimal import localcontext
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import stat
import tempfile

import decision_outcome_provenance as p

VERSION="GENESIS_PROSPECTIVE_EVIDENCE_V1"
MAX_RAW=4096
MAX_BODY=16384
MAX_ROWS=12000
MAX_DB=32*1024*1024
MAX_GAP_MS=5000
MAX_LATENCY_MS=1000
MAX_ACK_MS=2000
MAX_DRIFT_MS=250
KINDS=("ANCHOR","OPEN","FRAME","CLOSE","GAP")
PHASES=("ENTRY","EXIT")
REASONS=("DISCONNECT","QUEUE_OVERFLOW","SOURCE_GAP","CLOCK_UNCERTAIN","RECOVERY")
FIXTURE_PREFIX="genesis-evidence-fixture-"
SCHEMA_DDL="""
CREATE TABLE meta (id INTEGER PRIMARY KEY CHECK(id=1), schema TEXT NOT NULL, plan TEXT NOT NULL, policy TEXT NOT NULL);
CREATE TABLE events (seq INTEGER PRIMARY KEY, hash TEXT NOT NULL UNIQUE, body BLOB NOT NULL);
CREATE TRIGGER event_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER event_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER meta_no_update BEFORE UPDATE ON meta BEGIN SELECT RAISE(ABORT,'frozen'); END;
CREATE TRIGGER meta_no_delete BEFORE DELETE ON meta BEGIN SELECT RAISE(ABORT,'frozen'); END;
"""

def need(ok,code):
    p.need(ok,code)

def wire(x):
    return json.dumps(x,sort_keys=True,separators=(",",":"),ensure_ascii=True,allow_nan=False).encode("ascii")

def sha(x):
    return hashlib.sha256(x).hexdigest()

def strict_json(raw,cap):
    need(type(raw) is bytes and 0<len(raw)<=cap,"BYTE_LIMIT")
    def pairs(xs):
        d={}
        for k,v in xs:
            need(k not in d,"DUPLICATE_JSON_KEY")
            d[k]=v
        return d
    def reject(_):
        raise p.Unqualified("NONFINITE_OR_FLOAT_JSON")
    try:
        return json.loads(raw.decode("utf-8"),object_pairs_hook=pairs,parse_constant=reject,parse_float=reject)
    except (UnicodeError,json.JSONDecodeError,RecursionError):
        raise p.Unqualified("INVALID_JSON") from None

def fixture_policy(plan,notional="12"):
    p.plan_check(plan);p.number(notional,positive=True)
    return {"schema":VERSION,"plan_sha256":p.digest(plan),"minimum_quote_notional":notional,
            "max_spread_bps":20,"max_gap_ms":MAX_GAP_MS,"max_latency_ms":MAX_LATENCY_MS,
            "max_ack_ms":MAX_ACK_MS,"clock_drift_ms":MAX_DRIFT_MS,
            "max_rows":MAX_ROWS,"max_db_bytes":MAX_DB,"source_mode":"SYNTHETIC_ONLY"}

def validate_policy(plan,policy):
    need(type(policy) is dict and "minimum_quote_notional" in policy,"POLICY_SCHEMA")
    need(wire(policy)==wire(fixture_policy(plan,policy["minimum_quote_notional"])),"POLICY_DRIFT")
    return p.digest(policy)

def fixture_path(path,create=False):
    q=Path(path);d=q.parent
    need(q.is_absolute() and q.name=="evidence.sqlite3" and d.name.startswith(FIXTURE_PREFIX),"FIXTURE_PATH_ONLY")
    need(d.resolve(strict=True)==d,"FIXTURE_PARENT_SYMLINK")
    need(d.parent==Path(tempfile.gettempdir()).resolve(strict=True),"FIXTURE_TEMP_ROOT_ONLY")
    s=d.stat()
    need(stat.S_ISDIR(s.st_mode) and s.st_uid==os.getuid() and s.st_mode&0o077==0,"FIXTURE_PARENT_PERMISSIONS")
    for suffix in ("-journal","-wal","-shm"):
        side=Path(str(q)+suffix)
        if os.path.lexists(side):
            st=side.lstat()
            need(not create and suffix=="-journal" and stat.S_ISREG(st.st_mode)
                 and st.st_nlink==1 and st.st_uid==os.getuid() and st.st_mode&0o077==0
                 and st.st_size<=MAX_DB+2*1024*1024,"FIXTURE_SIDECAR_UNSAFE")
    if create:
        need(not os.path.lexists(q),"FIXTURE_ALREADY_EXISTS")
    else:
        s=q.lstat()
        need(stat.S_ISREG(s.st_mode) and s.st_nlink==1 and s.st_uid==os.getuid()
             and s.st_mode&0o077==0 and s.st_size<=MAX_DB,"FIXTURE_FILE_UNSAFE")
    return q

def clock(wall,mono,epoch):
    p.ms(wall)
    need(type(mono) is int and 0<=mono<2**63,"MONOTONIC_INVALID")
    p.ident(epoch)
    return {"wall_ms":wall,"mono_ns":mono,"epoch":epoch}

def check_clock(c):
    p.fields(c,"wall_ms mono_ns epoch")
    return clock(c["wall_ms"],c["mono_ns"],c["epoch"])

def clock_after(a,b,same_epoch=False):
    check_clock(a);check_clock(b)
    need(b["wall_ms"]>=a["wall_ms"],"WALL_CLOCK_REGRESSION")
    if a["epoch"]==b["epoch"]:
        need(b["mono_ns"]>=a["mono_ns"],"MONOTONIC_REGRESSION")
        drift=abs((b["wall_ms"]-a["wall_ms"])*1000000-(b["mono_ns"]-a["mono_ns"]))
        need(drift<=MAX_DRIFT_MS*1000000,"CLOCK_DRIFT")
    else:
        need(not same_epoch,"ACK_EPOCH_MISMATCH")

class Journal:
    """One explicit synthetic workspace; transaction per capture and ACK.

    No default path. SQLite DELETE journal + synchronous EXTRA, local FS only.
    A capture is committed before ACK creation. A missing ACK is never repaired.
    Checkpoints are local claims, supplied independently for exact replay.
    """
    def __init__(self,path,plan,policy,create=False):
        self.plan_hash=p.plan_check(plan)
        self.policy_hash=validate_policy(plan,policy)
        self.path=fixture_path(path,create)
        if create:
            fd=os.open(self.path,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600)
            os.close(fd)
        self.db=sqlite3.connect(self.path.as_uri()+"?mode=rw",uri=True,isolation_level=None,timeout=0.5)
        try:
            mode=self.db.execute("PRAGMA journal_mode=DELETE").fetchone()[0]
            need(mode.lower()=="delete","JOURNAL_MODE")
            self.db.execute("PRAGMA synchronous=EXTRA")
            need(self.db.execute("PRAGMA synchronous").fetchone()[0]==3,"SYNCHRONOUS_MODE")
            self.db.execute("PRAGMA trusted_schema=OFF")
            page=self.db.execute("PRAGMA page_size").fetchone()[0]
            need(self.db.execute("PRAGMA max_page_count="+str(MAX_DB//page)).fetchone()[0]<=MAX_DB//page,"DB_CAP")
            if create:
                self.db.executescript("BEGIN IMMEDIATE;\n"+SCHEMA_DDL)
                self.db.execute("INSERT INTO meta VALUES (1,?,?,?)",(VERSION,self.plan_hash,self.policy_hash))
                self.db.execute("COMMIT")
                fd=os.open(self.path.parent,os.O_RDONLY|os.O_DIRECTORY)
                try:os.fsync(fd)
                finally:os.close(fd)
            need(self.db.execute("PRAGMA quick_check").fetchall()==[("ok",)],"DB_INTEGRITY")
            self._data_version=self.db.execute("PRAGMA data_version").fetchone()[0]
            self._pending_ack=None
            self.read()
            self._total_changes=self.db.total_changes
        except BaseException:
            self.db.close()
            raise

    def close(self):
        self.db.close()

    def __enter__(self):
        return self

    def __exit__(self,*_):
        self.close()

    def _verify_schema(self):
        actual={sql.strip().rstrip(";") for (sql,) in self.db.execute(
            "SELECT sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'") if type(sql) is str}
        expected={line.strip().rstrip(";") for line in SCHEMA_DDL.splitlines() if line.strip()}
        need(actual==expected,"DB_SCHEMA_DRIFT")
        need(self.db.execute("SELECT id,schema,plan,policy FROM meta").fetchall()==[(1,VERSION,self.plan_hash,self.policy_hash)],"META_PIN")

    def check_expected(self,expected):
        p.fields(expected,"schema plan_sha256 policy_sha256 event_count tip_sha256")
        need(expected["schema"]==VERSION and expected["plan_sha256"]==self.plan_hash
             and expected["policy_sha256"]==self.policy_hash,"EXPECTED_PIN")
        need(type(expected["event_count"]) is int and 0<=expected["event_count"]<=MAX_ROWS,"CHECKPOINT_COUNT_TYPE_OR_LIMIT")
        p.pin(expected["tip_sha256"])

    def read(self):
        self._verify_schema()
        rows=[];previous=p.ZERO
        for seq,h,body in self.db.execute("SELECT seq,hash,body FROM events ORDER BY seq"):
            need(len(rows)<MAX_ROWS and seq==len(rows)+1,"ROW_SEQUENCE_OR_LIMIT")
            e=strict_json(body,MAX_BODY)
            p.fields(e,"schema plan_sha256 policy_sha256 sequence previous_sha256 kind clock payload")
            need(e["schema"]==VERSION and e["plan_sha256"]==self.plan_hash and e["policy_sha256"]==self.policy_hash,"EVENT_PIN")
            need(type(e["sequence"]) is int and e["sequence"]==seq and e["previous_sha256"]==previous,"CHAIN_SEQUENCE")
            need(h==sha(body) and wire(e)==body,"CHAIN_HASH_OR_ENCODING")
            need(e["kind"] in (*KINDS,"ACK"),"KIND")
            check_clock(e["clock"])
            rows.append((h,e));previous=h
        return rows

    def checkpoint(self):
        rows=self.read()
        return {"schema":VERSION,"plan_sha256":self.plan_hash,"policy_sha256":self.policy_hash,
                "event_count":len(rows),"tip_sha256":rows[-1][0] if rows else p.ZERO}

    def _append(self,kind,c,payload,expected):
        need(kind in (*KINDS,"ACK"),"KIND")
        check_clock(c)
        self.check_expected(expected)
        self.db.execute("BEGIN IMMEDIATE")
        try:
            self._verify_schema()
            version=self.db.execute("PRAGMA data_version").fetchone()[0]
            if version!=self._data_version or self.db.total_changes!=self._total_changes:
                self.read()
            last=self.db.execute("SELECT seq,hash,body FROM events ORDER BY seq DESC LIMIT 1").fetchone()
            n,h=(last[0],last[1]) if last else (0,p.ZERO)
            need(type(expected["event_count"]) is int and (n,h)==(expected["event_count"],expected["tip_sha256"]),"STALE_WRITER_TIP")
            need(n<MAX_ROWS,"ROW_LIMIT")
            if last:
                need(sha(last[2])==h,"CHAIN_HASH_OR_ENCODING")
                before=strict_json(last[2],MAX_BODY)
                clock_after(before["clock"],c,same_epoch=kind=="ACK")
            if kind=="ACK":
                p.fields(payload,"capture_sha256")
                need(self._pending_ack==h and h!=p.ZERO,"ACK_NOT_PENDING_IN_PROCESS")
                need(last is not None and before["kind"] in KINDS and payload["capture_sha256"]==h,"ACK_BINDING")
                need(c["wall_ms"]-before["clock"]["wall_ms"]<=MAX_ACK_MS,"ACK_TOO_LATE")
            e={"schema":VERSION,"plan_sha256":self.plan_hash,"policy_sha256":self.policy_hash,
               "sequence":n+1,"previous_sha256":h,"kind":kind,"clock":c,"payload":payload}
            body=wire(e);need(len(body)<=MAX_BODY,"BODY_LIMIT")
            strict_json(body,MAX_BODY)
            new=sha(body)
            self.db.execute("INSERT INTO events VALUES (?,?,?)",(n+1,new,body))
            self.db.execute("COMMIT")
            self._data_version=version
            self._total_changes=self.db.total_changes
            return {**expected,"event_count":n+1,"tip_sha256":new}
        except BaseException:
            if self.db.in_transaction:self.db.execute("ROLLBACK")
            raise

    def capture(self,kind,c,payload,expected,after_commit_clock):
        """The clock callback is invoked only AFTER SQLite commit returns.

        Callback failure leaves an unacknowledged durable event. Never add an
        ACK on reopen: only this in-process sequence can produce one. In this
        lab clocks are synthetic, not trusted time attestations.
        """
        need(kind in KINDS,"CAPTURE_KIND")
        self.check_expected(expected)
        need(expected["event_count"]+2<=MAX_ROWS,"CAPTURE_ACK_ROW_BUDGET")
        need(self._pending_ack is None,"CAPTURE_REENTRANT")
        local=self._append(kind,c,payload,expected)
        self._pending_ack=local["tip_sha256"]
        try:
            ack=after_commit_clock()
            final=self._append("ACK",ack,{"capture_sha256":local["tip_sha256"]},local)
            return local["tip_sha256"],final
        finally:
            self._pending_ack=None

def frame_payload(stream,raw):
    p.ident(stream)
    need(type(raw) is bytes and 0<len(raw)<=MAX_RAW,"FRAME_BYTE_LIMIT")
    return {"stream":stream,"raw_b64":base64.b64encode(raw).decode("ascii"),"raw_sha256":sha(raw)}

def quote(raw,market,stream):
    q=strict_json(raw,MAX_RAW)
    p.fields(q,"schema stream sequence venue instrument event_ms bid ask bid_size ask_size")
    need(q["schema"]=="SYNTHETIC_BBO_V1" and q["stream"]==stream,"FRAME_SOURCE")
    need(q["venue"]==market["venue"] and q["instrument"]==market["instrument"],"FRAME_MARKET")
    need(type(q["sequence"]) is int and 1<=q["sequence"]<2**53,"FRAME_SEQUENCE")
    p.ms(q["event_ms"])
    b,a=p.number(q["bid"],positive=True),p.number(q["ask"],positive=True)
    bs,az=p.number(q["bid_size"],nonnegative=True),p.number(q["ask_size"],nonnegative=True)
    need(b<=a,"CROSSED_QUOTE")
    return q,b,a,bs,az

def anchor(event,plan,received):
    """Validate identity of a parent decision; full parent replay still required."""
    p.fields(event,"schema plan_sha256 sequence previous_sha256 kind asset venue instrument event_ms received_ms committed_ms producer_id source_sha256 source_event_id payload sha256")
    need(event["schema"]==p.VERSION and event["plan_sha256"]==p.digest(plan) and event["kind"]=="DECISION","ANCHOR_PLAN")
    need(p.pin(event["sha256"])==p.event_hash(event),"ANCHOR_HASH")
    a=event["asset"];need(a in plan["markets"],"ANCHOR_ASSET")
    m=plan["markets"][a];s=plan["sources"]["baseline"]
    need(event["venue"]==m["venue"] and event["instrument"]==m["instrument"],"ANCHOR_MARKET")
    need(event["producer_id"]==s["producer_id"] and event["source_sha256"]==s["source_sha256"],"ANCHOR_SOURCE")
    d=event["payload"]
    p.fields(d,"decision_id slot_ms baseline_action baseline_known_ms baseline_config_sha256 baseline_inputs_sha256 candle_refs")
    slot=p.ms(d["slot_ms"])
    need(event["event_ms"]==slot and slot%p.HOUR==300000 and plan["start_ms"]<=slot<plan["end_ms"],"ANCHOR_SLOT")
    need(d["decision_id"]==p.decision_id(p.digest(plan),a,slot) and d["baseline_config_sha256"]==plan["baseline_config_sha256"],"ANCHOR_ID_OR_CONFIG")
    need(d["baseline_action"] in ("BUY","SELL","NONE") and slot-60000<=p.ms(d["baseline_known_ms"])<=slot,"ANCHOR_ACTION_OR_KNOWLEDGE")
    p.pin(d["baseline_inputs_sha256"])
    need(type(d["candle_refs"]) is list and len(d["candle_refs"])==12,"ANCHOR_CANDLES")
    for h in d["candle_refs"]:p.pin(h)
    need(slot<=p.ms(event["received_ms"])<=p.ms(event["committed_ms"])<=received<=slot+60000,"ANCHOR_TIME")
    return a,slot,d["decision_id"]

def assess(journal,plan,policy,expected):
    """Replay the exact locally supplied checkpoint. No source authenticity claim."""
    need(validate_policy(plan,policy)==journal.policy_hash and p.digest(plan)==journal.plan_hash,"REPLAY_PIN")
    journal.check_expected(expected)
    rows=journal.read()
    actual={"schema":VERSION,"plan_sha256":journal.plan_hash,"policy_sha256":journal.policy_hash,
            "event_count":len(rows),"tip_sha256":rows[-1][0] if rows else p.ZERO}
    need(actual==expected,"CHECKPOINT_MISMATCH")
    captures=[];acks={};last=None;missing=0;epoch_changes=0
    for i,(h,e) in enumerate(rows):
        c=e["clock"]
        if last is not None:
            clock_after(last,c,same_epoch=e["kind"]=="ACK")
            epoch_changes+=int(last["epoch"]!=c["epoch"])
        last=c
        if e["kind"]=="ACK":
            p.fields(e["payload"],"capture_sha256")
            need(i>0 and rows[i-1][1]["kind"] in KINDS and rows[i-1][0]==e["payload"]["capture_sha256"],"ACK_BINDING")
            need(c["wall_ms"]-rows[i-1][1]["clock"]["wall_ms"]<=MAX_ACK_MS,"ACK_TOO_LATE")
            acks[rows[i-1][0]]=c
        else:
            captures.append((h,e))
    missing=sum(h not in acks for h,e in captures)
    anchors={};decision_ids=set();windows={};window_keys=set();reasons=Counter();choices=[]
    def invalid(w,why):
        if why not in w["errors"]:w["errors"].add(why)
    for h,e in captures:
        kind=e["kind"];c=e["clock"];t=c["wall_ms"];payload=e["payload"];ack=acks.get(h)
        if kind=="ANCHOR":
            p.fields(payload,"parent_decision")
            a,s,d=anchor(payload["parent_decision"],plan,t)
            need(d not in decision_ids,"ANCHOR_DUPLICATE")
            decision_ids.add(d);anchors[h]={"asset":a,"slot":s,"ack":ack,"decision_id":d}
            if ack is None:reasons["ANCHOR_UNACKNOWLEDGED"]+=1
        elif kind=="OPEN":
            p.fields(payload,"stream anchor_ref phase first_sequence")
            stream=p.ident(payload["stream"]);ref=p.pin(payload["anchor_ref"]);phase=payload["phase"]
            need(stream not in windows and ref in anchors and phase in PHASES and (ref,phase) not in window_keys,"WINDOW_ID_OR_REFERENCE")
            need(type(payload["first_sequence"]) is int and 1<=payload["first_sequence"]<2**53,"WINDOW_SEQUENCE")
            an=anchors[ref];start=(an["ack"]["wall_ms"] if an["ack"] else an["slot"]) if phase=="ENTRY" else an["slot"]+1800000
            end=an["slot"]+(60000 if phase=="ENTRY" else 1860000)
            w={"ref":ref,"phase":phase,"start":start,"end":end,"asset":an["asset"],"epoch":c["epoch"],
               "expected":payload["first_sequence"],"last":None,"candidate":None,"closed":False,"errors":set()}
            windows[stream]=w;window_keys.add((ref,phase))
            if t!=start or start>=end or ack is None or an["ack"] is None:invalid(w,"WINDOW_OPEN_UNQUALIFIED")
            if an["ack"] is not None and an["ack"]["epoch"]!=c["epoch"]:invalid(w,"CLOCK_EPOCH_CHANGED")
        else:
            need(type(payload) is dict and "stream" in payload,"STREAM_FIELD")
            stream=p.ident(payload["stream"]);need(stream in windows,"UNKNOWN_STREAM")
            w=windows[stream];need(not w["closed"],"EVENT_AFTER_WINDOW_CLOSE")
            if c["epoch"]!=w["epoch"]:invalid(w,"CLOCK_EPOCH_CHANGED")
            if ack is None:invalid(w,"MISSING_DURABLE_ACK")
            if kind=="GAP":
                p.fields(payload,"stream reason")
                need(payload["reason"] in REASONS,"GAP_REASON")
                invalid(w,payload["reason"])
            elif kind=="CLOSE":
                p.fields(payload,"stream final_sequence")
                w["closed"]=True
                if type(payload["final_sequence"]) is not int or payload["final_sequence"]!=w["expected"]-1:invalid(w,"FINAL_SEQUENCE")
                if not w["end"]<=t<=w["end"]+MAX_ACK_MS:invalid(w,"WINDOW_CLOSE_TIME")
                if w["last"] is None or w["end"]-w["last"]>MAX_GAP_MS:invalid(w,"TAIL_GAP")
            elif kind=="FRAME":
                p.fields(payload,"stream raw_b64 raw_sha256")
                try:
                    need(type(payload["raw_b64"]) is str and len(payload["raw_b64"])<=4*((MAX_RAW+2)//3),"FRAME_B64_LIMIT")
                    raw=base64.b64decode(payload["raw_b64"],validate=True)
                    need(sha(raw)==p.pin(payload["raw_sha256"]),"RAW_HASH")
                    q,b,a,bs,az=quote(raw,plan["markets"][w["asset"]],stream)
                    et=q["event_ms"]
                    if q["sequence"]!=w["expected"]:invalid(w,"SEQUENCE_GAP_OR_DUPLICATE")
                    w["expected"]=q["sequence"]+1
                    prior=w["last"] if w["last"] is not None else w["start"]
                    if not prior<=et<=prior+MAX_GAP_MS:invalid(w,"QUOTE_TIME_GAP_OR_REGRESSION")
                    w["last"]=et
                    if not w["start"]<=et<=w["end"] or not et<=t<=et+MAX_LATENCY_MS:invalid(w,"QUOTE_TIME_OR_LATENCY")
                    size=p.number(policy["minimum_quote_notional"],positive=True)
                    with localcontext() as ctx:
                        ctx.prec=80
                        eligible=((a-b)*10000<=b*policy["max_spread_bps"] and b*bs>=size and a*az>=size
                                  and ack is not None and ack["wall_ms"]<=w["end"]
                                  and (et>w["start"] if w["phase"]=="ENTRY" else et>=w["start"]))
                    if eligible and w["candidate"] is None:
                        w["candidate"]={"capture_ref":h,"event_ms":et,"receipt_ms":t,
                            "durable_ack_ms":ack["wall_ms"],"raw_sha256":payload["raw_sha256"]}
                except (p.Unqualified,ValueError,TypeError,KeyError,OverflowError):
                    invalid(w,"FRAME_INVALID")
    valid={}
    for stream,w in windows.items():
        if not w["closed"]:invalid(w,"WINDOW_NOT_CLOSED")
        if w["candidate"] is None:invalid(w,"NO_ELIGIBLE_QUOTE")
        if w["errors"]:reasons.update(w["errors"])
        else:valid[(w["ref"],w["phase"])]=w["candidate"]
    for ref,an in anchors.items():
        if (ref,"ENTRY") in valid and (ref,"EXIT") in valid:
            choices.append({"anchor_ref":ref,"decision_id":an["decision_id"],"asset":an["asset"],
                "entry":valid[(ref,"ENTRY")],"exit":valid[(ref,"EXIT")]})
    # A recovery/clock-epoch break or missing ACK anywhere prevents even a
    # structurally clean fixture verdict. Never select around a known gap.
    clean=missing==0 and epoch_changes==0 and not reasons and len(choices)==len(anchors) and bool(anchors)
    return {"schema":VERSION,"checkpoint":actual,"captures":len(captures),"missing_acks":missing,
            "clock_epoch_changes":epoch_changes,"anchors":len(anchors),"windows":len(windows),
            "valid_windows":len(valid),"window_rejection_reasons":dict(reasons),
            "candidate_pairs":len(choices) if clean else 0,"selected_quote_refs":choices if clean else [],
            "structural_status":"SYNTHETIC_WINDOWS_CONSISTENT_UNATTESTED" if clean else "HOLD",
            "parent_full_replay_required":True,"external_attestation_required":True,
            "real_data_verdict":"DATA_NOT_QUALIFIED","adaptive_learning_eligible_rows":0,
            "execution_authority":"NONE","production_authorized":False}
