"""Pre-admission learning evidence v1: synthetic, isolated journal + pilot bridge.

No production imports, scorer calls, order functions, network, clock changes,
or production paths. Supplied timestamps are fixture claims, not trusted clock
or fsync completion measurements. The journal records every supplied cycle
outcome and admission observations separately. Complete real capture, actual
writer integration and independent attestation are external prerequisites.
"""
import copy
import os
import sqlite3
from collections import Counter, defaultdict

import core
import decision_outcome_provenance as p
import prospective_evidence as q
import pilot_evidence as pilot

VERSION="GENESIS_PRE_ADMISSION_LEARNING_EVIDENCE_V1"
MAX_RECORDS=12000
MAX_BODY=32768
MAX_BYTES=16*1024*1024
GAPS=("NOT_OBSERVED","NOT_CONFIGURED","MARKET_DATA_MISSING","SCORING_ERROR",
      "CANDLE_PROVENANCE_INVALID","CAPTURE_FAILED")
ADMISSION=("APPROVED","REJECTED","NOT_ATTEMPTED")
DDL="""CREATE TABLE meta (id INTEGER PRIMARY KEY CHECK(id=1), schema TEXT NOT NULL, contract_sha256 TEXT NOT NULL);
CREATE TABLE records (seq INTEGER PRIMARY KEY, sha256 TEXT NOT NULL UNIQUE, body BLOB NOT NULL);
CREATE TRIGGER records_no_update BEFORE UPDATE ON records BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER records_no_delete BEFORE DELETE ON records BEGIN SELECT RAISE(ABORT,'append only'); END;
CREATE TRIGGER meta_no_update BEFORE UPDATE ON meta BEGIN SELECT RAISE(ABORT,'frozen'); END;
CREATE TRIGGER meta_no_delete BEFORE DELETE ON meta BEGIN SELECT RAISE(ABORT,'frozen'); END;"""

def need(ok,code):
    p.need(ok,code)

def contract_check(contract):
    p.fields(contract,"schema pilot_contract scanner_source_sha256 candle_writer_sha256")
    need(contract["schema"]==VERSION,"CAPTURE_VERSION")
    plan=pilot.contract_check(contract["pilot_contract"],contract["pilot_contract"]["research_head"])
    need(contract["scanner_source_sha256"]==core.PINNED_BASELINE["bot.py"],"SCANNER_SOURCE_PIN")
    need(p.pin(contract["candle_writer_sha256"])!=p.ZERO,"CANDLE_WRITER_PIN")
    return plan

def checkpoint(contract,records):
    return {"contract_sha256":p.digest(contract),"record_count":len(records),
            "tip_sha256":records[-1]["sha256"] if records else p.ZERO}

def seal(contract,sequence,previous,kind,payload):
    e={"schema":VERSION,"contract_sha256":p.digest(contract),"sequence":sequence,
       "previous_sha256":previous,"kind":kind,"payload":copy.deepcopy(payload)}
    return {**e,"sha256":p.event_hash(e)}

def explicit_cycle(cycle_id,started_ms,ended_ms,captured_ms,observations):
    """Preserve every supplied per-asset outcome; explicitly mark absent assets.

    An unobserved asset is a GAP, never a synthesized NONE. A caller with
    multiple evaluations per asset must provide separate actual cycle IDs;
    duplicate rows in one cycle are rejected, not silently collapsed.
    """
    need(type(observations) is list and len(observations)<=len(p.ASSETS),"CYCLE_ROWS")
    by_asset={}
    for o in observations:
        need(type(o) is dict and o.get("asset") in p.ASSETS,"CYCLE_ASSET")
        need(o["asset"] not in by_asset,"CYCLE_DUPLICATE_ASSET")
        by_asset[o["asset"]]=copy.deepcopy(o)
    return {"cycle_id":cycle_id,"started_ms":started_ms,"ended_ms":ended_ms,
            "captured_ms":captured_ms,"outcomes":[by_asset.get(a,
                {"asset":a,"kind":"GAP","observed_ms":ended_ms,"reason":"NOT_OBSERVED"})
                for a in p.ASSETS]}

def validate(contract,records,expected):
    plan=contract_check(contract);ch=p.digest(contract)
    p.fields(expected,"contract_sha256 record_count tip_sha256")
    need(expected["contract_sha256"]==ch and type(expected["record_count"]) is int
         and expected["record_count"]==len(records),"CAPTURE_CHECKPOINT_COUNT")
    p.pin(expected["tip_sha256"])
    need(type(records) is list and len(records)<=MAX_RECORDS,"CAPTURE_RECORD_LIMIT")
    prior=p.ZERO;last=0;total=0;cycles={};cycle_ids=set();candles={};candle_slots=set()
    outcomes=defaultdict(list);admissions={};counts=Counter()
    def captured(t):
        nonlocal last
        t=p.ms(t)
        need(last<=t and plan["frozen_ms"]<=t<plan["end_ms"],"CAPTURE_CHRONOLOGY")
        last=t
    for i,e in enumerate(records,1):
        p.fields(e,"schema contract_sha256 sequence previous_sha256 kind payload sha256")
        need(e["schema"]==VERSION and e["contract_sha256"]==ch and type(e["sequence"]) is int
             and e["sequence"]==i and e["previous_sha256"]==prior,"CAPTURE_CHAIN")
        body=q.wire(e);total+=len(body)
        need(len(body)<=MAX_BODY and total<=MAX_BYTES,"CAPTURE_BYTE_LIMIT")
        need(p.pin(e["sha256"])==p.event_hash(e),"CAPTURE_HASH")
        prior=e["sha256"];x=e["payload"]
        if e["kind"]=="CANDLE":
            # Store the exact normalized candle event and its source receipt
            # digest. Real source and actual durable receipt remain external.
            p.fields(x,"event receipt_sha256 writer_sha256")
            c=x["event"]
            p.fields(c,"schema plan_sha256 sequence previous_sha256 kind asset venue instrument event_ms received_ms committed_ms producer_id source_sha256 source_event_id payload sha256")
            need(c["schema"]==p.VERSION and c["plan_sha256"]==p.digest(plan)
                 and c["kind"]=="CANDLE" and c["asset"] in p.ASSETS,"CANDLE_SCOPE")
            need(c["sha256"]==p.event_hash(c) and x["writer_sha256"]==contract["candle_writer_sha256"]
                 and p.pin(x["receipt_sha256"])!=p.ZERO,"CANDLE_RECEIPT_PIN")
            market=plan["markets"][c["asset"]];src=plan["sources"]["market"]
            need((c["venue"],c["instrument"])==(market["venue"],market["instrument"])
                 and (c["producer_id"],c["source_sha256"])==(src["producer_id"],src["source_sha256"]),"CANDLE_SOURCE")
            p.ident(c["source_event_id"]);p.fields(c["payload"],"close")
            p.number(c["payload"]["close"],positive=True)
            t,r,k=map(p.ms,(c["event_ms"],c["received_ms"],c["committed_ms"]))
            need(t%p.HOUR==0 and plan["start_ms"]-12*p.HOUR<=t<plan["end_ms"]
                 and t<=r<=k and k-t<=60000,"CANDLE_CHRONOLOGY")
            key=(c["asset"],t)
            need(key not in candle_slots and c["sha256"] not in candles,"CANDLE_DUPLICATE")
            captured(k);candle_slots.add(key);candles[c["sha256"]]=c;counts["CANDLE"]+=1
        elif e["kind"]=="CYCLE":
            p.fields(x,"cycle_id started_ms ended_ms captured_ms outcomes")
            cid=p.ident(x["cycle_id"]);s,t,k=map(p.ms,(x["started_ms"],x["ended_ms"],x["captured_ms"]))
            need(cid not in cycle_ids and plan["start_ms"]<=s<=t<=k<plan["end_ms"],"CYCLE_TIME_OR_ID")
            need(k-t<=60000,"CYCLE_CAPTURE_DELAY")
            captured(k);cycle_ids.add(cid)
            rr=x["outcomes"]
            need(type(rr) is list and len(rr)==len(p.ASSETS) and
                 all(type(o) is dict for o in rr) and
                 [o.get("asset") for o in rr]==list(p.ASSETS),"CYCLE_EXACT_ASSETS")
            for o in rr:
                a=o["asset"];obs=p.ms(o.get("observed_ms"))
                need(s<=obs<=t,"EVALUATION_TIME")
                if o.get("kind")=="EVALUATED":
                    p.fields(o,"asset kind observed_ms action bull_score bear_score config_sha256 inputs_sha256 candle_refs")
                    need(o["action"] in core.ACTIONS,"EVALUATION_ACTION")
                    p.number(o["bull_score"]);p.number(o["bear_score"])
                    need(o["config_sha256"]==plan["baseline_config_sha256"]
                         and p.pin(o["inputs_sha256"])!=p.ZERO,"EVALUATION_INPUT_PIN")
                    refs=o["candle_refs"]
                    need(type(refs) is list and len(refs)==12,"EVALUATION_CANDLE_COUNT")
                    hour=obs-obs%p.HOUR
                    for j,ref in enumerate(refs):
                        ce=candles.get(p.pin(ref))
                        need(ce is not None and ce["asset"]==a and
                             ce["event_ms"]==hour-(11-j)*p.HOUR and
                             ce["committed_ms"]<=obs,"EVALUATION_CANDLE_PROVENANCE")
                    counts["EVALUATED"]+=1;counts["ACTION_"+o["action"]]+=1
                elif o.get("kind")=="GAP":
                    p.fields(o,"asset kind observed_ms reason")
                    need(o["reason"] in GAPS,"GAP_REASON")
                    counts["GAP"]+=1
                else:raise p.Unqualified("EVALUATION_KIND")
                outcomes[a].append((obs,k,e["sha256"],o))
            cycles[e["sha256"]]=x;counts["CYCLE"]+=1
        elif e["kind"]=="ADMISSION":
            p.fields(x,"cycle_ref asset observation_id observed_ms status reason")
            cy=cycles.get(p.pin(x["cycle_ref"]));a=x["asset"]
            need(cy is not None and a in p.ASSETS,"ADMISSION_REFERENCE")
            o=cy["outcomes"][p.ASSETS.index(a)]
            need(o["kind"]=="EVALUATED","ADMISSION_WITHOUT_EVALUATION")
            t=p.ms(x["observed_ms"]);captured(t)
            need(t>=cy["captured_ms"] and x["status"] in ADMISSION,"ADMISSION_TIME_OR_STATUS")
            need(o["action"]!="NONE" or x["status"]=="NOT_ATTEMPTED","ADMISSION_NONE")
            aid=p.ident(x["observation_id"]);p.ident(x["reason"])
            key=(x["cycle_ref"],a,aid)
            need(key not in admissions,"ADMISSION_DUPLICATE")
            admissions[key]=x;counts["ADMISSION_"+x["status"]]+=1
        else:raise p.Unqualified("CAPTURE_KIND")
    need(prior==expected["tip_sha256"],"CAPTURE_CHECKPOINT_TIP")
    return {"checkpoint":copy.deepcopy(expected),"counts":dict(counts),"outcomes":outcomes,
            "candles":candles,"admissions":admissions,"last_capture_ms":last}

def slots(contract,records,expected):
    """Deterministic latest actual evaluation within the existing 60s window.

    Do not fall back from a later GAP or an ambiguous latest observation.
    A late durable receipt cannot be used even if its evaluation time fits.
    No missing observation is converted to a baseline abstention.
    """
    plan=contract_check(contract);v=validate(contract,records,expected)
    chosen={};gaps=[]
    for h in range(plan["start_ms"],plan["end_ms"],p.HOUR):
        slot=h+300000
        for a in p.ASSETS:
            candidates=[r for r in v["outcomes"].get(a,[]) if slot-60000<=r[0]<=slot]
            reason=None
            if not candidates:reason="NO_OBSERVATION_IN_WINDOW"
            else:
                latest=max(r[0] for r in candidates)
                top=[r for r in candidates if r[0]==latest]
                if len(top)!=1:reason="AMBIGUOUS_LATEST_OBSERVATION"
                else:
                    obs,k,ref,o=top[0]
                    if k>slot:reason="CAPTURE_AFTER_SLOT"
                    elif o["kind"]=="GAP":reason=o["reason"]
                    else:chosen[(a,slot)]=(obs,k,ref,o)
            if reason:gaps.append({"asset":a,"slot_ms":slot,"reason":reason})
    return chosen,gaps,v

def verify_pilot(contract,records,expected,contract_raw,contract_sha,
                 manifest_raw,manifest_sha,events_raw,expected_head):
    """Require pre-admission capture lineage as well as exact pilot replay."""
    plan=contract_check(contract)
    need(q.wire(contract["pilot_contract"])==contract_raw and q.sha(contract_raw)==contract_sha,"PILOT_CAPTURE_CONTRACT")
    selected,gaps,index=slots(contract,records,expected)
    need(not gaps and len(selected)==pilot.SLOTS,"PRE_ADMISSION_SLOT_GAPS")
    verified=pilot.verify(contract_raw,contract_sha,manifest_raw,manifest_sha,events_raw,expected_head)
    manifest=pilot.decode(manifest_raw,pilot.MAX_MANIFEST_BYTES,manifest_sha)
    events=pilot.decode(events_raw,pilot.MAX_EVENTS_BYTES,manifest["events_sha256"])
    for e in events:
        if e["kind"]=="CANDLE":
            need(e["sha256"] in index["candles"] and q.wire(index["candles"][e["sha256"]])==q.wire(e),
                 "PILOT_CANDLE_NOT_CAPTURED")
        elif e["kind"]=="DECISION":
            obs,k,_,o=selected[(e["asset"],e["event_ms"])]
            d=e["payload"]
            need(d["baseline_known_ms"]==obs and k<=e["committed_ms"]
                 and d["baseline_action"]==o["action"] and d["baseline_config_sha256"]==o["config_sha256"]
                 and d["baseline_inputs_sha256"]==o["inputs_sha256"]
                 and d["candle_refs"]==o["candle_refs"],"PILOT_PRE_ADMISSION_BINDING")
    return {**verified,"pre_admission_capture_verified":True,"capture_checkpoint":copy.deepcopy(expected),
            "capture_counts":index["counts"],"actual_producer_integration_verified":False,
            "external_authentication_required":True,"adaptive_learning_eligible_rows":0,
            "real_data_verdict":"DATA_NOT_QUALIFIED"}

class Journal:
    """Local synthetic SQLite store; no live writer or clock certification."""
    def __init__(self,path,contract,create=False):
        contract_check(contract);self.contract=copy.deepcopy(contract);self.ch=p.digest(contract)
        self.path=q.fixture_path(path,create)
        if create:
            fd=os.open(self.path,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600);os.close(fd)
        self.db=sqlite3.connect(self.path.as_uri()+"?mode=rw",uri=True,isolation_level=None,timeout=0.5)
        try:
            need(self.db.execute("PRAGMA journal_mode=DELETE").fetchone()[0].lower()=="delete","JOURNAL_MODE")
            self.db.execute("PRAGMA synchronous=EXTRA")
            need(self.db.execute("PRAGMA synchronous").fetchone()[0]==3,"DURABILITY_MODE")
            self.db.execute("PRAGMA trusted_schema=OFF")
            page=self.db.execute("PRAGMA page_size").fetchone()[0]
            need(self.db.execute("PRAGMA max_page_count="+str(q.MAX_DB//page)).fetchone()[0]<=q.MAX_DB//page,"DB_CAP")
            if create:
                self.db.executescript("BEGIN IMMEDIATE;\n"+DDL)
                self.db.execute("INSERT INTO meta VALUES (1,?,?)",(VERSION,self.ch))
                self.db.execute("COMMIT")
                fd=os.open(self.path.parent,os.O_RDONLY|os.O_DIRECTORY)
                try:os.fsync(fd)
                finally:os.close(fd)
            need(self.db.execute("PRAGMA quick_check").fetchall()==[("ok",)],"DB_INTEGRITY")
            self.readback()
        except BaseException:self.db.close();raise
    def close(self):self.db.close()
    def __enter__(self):return self
    def __exit__(self,*_):self.close()
    def _scan(self,expected=None):
        actual={s.strip().rstrip(";") for (s,) in self.db.execute(
            "SELECT sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'") if type(s) is str}
        need(actual=={s.strip().rstrip(";") for s in DDL.splitlines()},"CAPTURE_SCHEMA_DRIFT")
        need(self.db.execute("SELECT id,schema,contract_sha256 FROM meta").fetchall()==[(1,VERSION,self.ch)],"CAPTURE_META_PIN")
        n,m,b=self.db.execute("SELECT count(*),coalesce(max(length(body)),0),coalesce(sum(length(body)),0) FROM records").fetchone()
        need(n<=MAX_RECORDS and m<=MAX_BODY and b<=MAX_BYTES,"CAPTURE_RESOURCE_CAP")
        records=[]
        for seq,h,body in self.db.execute("SELECT seq,sha256,body FROM records ORDER BY seq"):
            e=q.strict_json(body,MAX_BODY)
            need(q.wire(e)==body and e.get("sequence")==seq and e.get("sha256")==h,"CAPTURE_STORAGE_BINDING")
            records.append(e)
        cp=checkpoint(self.contract,records)
        if expected is not None:need(q.wire(cp)==q.wire(expected),"CAPTURE_EXTERNAL_CHECKPOINT")
        validate(self.contract,records,cp)
        return records,cp
    def readback(self,expected=None):
        self.db.execute("BEGIN")
        try:
            result=self._scan(expected);self.db.execute("COMMIT");return result
        except BaseException:
            if self.db.in_transaction:self.db.execute("ROLLBACK")
            raise
    def _insert(self,e):
        self.db.execute("INSERT INTO records VALUES (?,?,?)",(e["sequence"],e["sha256"],q.wire(e)))
    def append(self,expected,items):
        """Bounded atomic batch (one item per normal capture). Expected pin mandatory."""
        p.fields(expected,"contract_sha256 record_count tip_sha256")
        need(type(items) is list and 1<=len(items)<=MAX_RECORDS,"CAPTURE_BATCH")
        self.db.execute("BEGIN IMMEDIATE")
        try:
            records,cp=self._scan(expected)
            need(len(records)+len(items)<=MAX_RECORDS,"CAPTURE_RECORD_LIMIT")
            new=[]
            for kind,payload in items:
                e=seal(self.contract,len(records)+len(new)+1,cp["tip_sha256"] if not new else new[-1]["sha256"],kind,payload)
                new.append(e)
            target=checkpoint(self.contract,records+new)
            validate(self.contract,records+new,target)
            for e in new:self._insert(e)
            self.db.execute("COMMIT")
            return target
        except BaseException:
            if self.db.in_transaction:self.db.execute("ROLLBACK")
            raise
