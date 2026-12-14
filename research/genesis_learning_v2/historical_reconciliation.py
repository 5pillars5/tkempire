#!/usr/bin/env python3
"""Historical intelligence reconciliation v1. Offline research only.

Reads six allowlisted files; no engine imports, orders, network, credentials,
policy generation, installation or state changes. Default aggregate stdout.
"""
import argparse
from collections import Counter, defaultdict
from datetime import datetime, timezone
from decimal import Decimal
import hashlib
import json
import os
from pathlib import Path
import re
import stat

VERSION="GENESIS_HISTORICAL_INTELLIGENCE_RECONCILIATION_V1"
ROOT=Path("/root/tkempire/data/genesis")
FILES={
    "canonical":"canonical_closed_trades.json",
    "intake":"canonical_learning_intake.json",
    "registry":"canonical_trade_identity_registry.json",
    "lifecycle":"trade_lifecycle_ledger.json",
    "decision_canonical":"canonical_decision_evidence.json",
    "decision_log":"decision_evidence_log.json",
}
CAP=64*1024*1024
MAX_ROWS=20000
ID=re.compile(r"[A-Za-z0-9_.:-]{1,160}")
ASSETS=frozenset("ADA APT ARB AVAX BNB BTC DOGE DOT ETH INJ LINK OP SOL TIA XRP".split())
FIELDS=("coin","direction","opened_at","closed_at","entry_price","exit_price","pnl","result")
NUMBERS=frozenset(("entry_price","exit_price","pnl"))
PRIMARY=("evidence_id","decision_id")
V2_FIELDS=frozenset(("asset","decision_at","baseline_known_at","baseline_action",
    "baseline_config_sha256","candles","entry","exit","carry_buy_bps",
    "carry_sell_bps","carry_known_at"))
REF_PATHS=((),("evidence",),("decision",),("decision_evidence",),("metadata",),
           ("provenance",),("source_record",),("details",),("payload",))
REF_FIELDS=(("evidence_id","evidence_id"),("decision_evidence_id","evidence_id"),
            ("decision_id","decision_id"))
PROFILE_FIELDS=frozenset("""
evidence_id decision_id decision_evidence_id trade_id trade_key source_trade_id
canonical_trade_id source coin asset direction action decision_at decision_timestamp
timestamp timestamp_utc created_at inputs_available_at available_at known_at known_ms
received_at received_ms baseline_known_at baseline_action baseline_score
baseline_config_sha256 candles candles_1h candles_4h bid ask best_bid best_ask
orderbook order_book entry exit carry_buy_bps carry_sell_bps carry_known_at
fee fees fee_quote quantity funding pnl_unit quote_currency policy_id weights_hash status
""".split())
CONTAINERS=frozenset("""
evidence decision decision_evidence metadata provenance source_record details
payload context inputs snapshot record trade market market_data baseline
candles candles_1h candles_4h entry exit orderbook order_book quote quotes
""".split())

class Unqualified(ValueError):
    pass

def require(ok,code):
    if not ok:
        raise Unqualified(code)

def safe_id(v):
    return v if type(v) is str and ID.fullmatch(v) else None

def aware(v):
    if type(v) is not str or len(v)>64:
        return None
    try:
        d=datetime.fromisoformat(v.replace("Z","+00:00"))
        return d.astimezone(timezone.utc) if d.tzinfo else None
    except (ValueError,OverflowError):
        return None

def dec(v):
    if type(v) not in (int,Decimal):
        return None
    n=Decimal(v)
    return n if n.is_finite() and abs(n)<=Decimal("1000000000000") else None

def label(v):
    if type(v) is not str:
        return "UNKNOWN"
    v=v.strip().upper()
    if v in ("BE","BREAKEVEN","BREAK_EVEN"):
        return "BREAKEVEN"
    if v in ("WIN","LOSS"):
        return v
    if v in ("PARTIAL","TP","TP1","TP2","TAKE_PROFIT"):
        return "PARTIAL_OR_EXIT_EVENT"
    if v in ("SL","STOP","STOP_LOSS"):
        return "STOP_EVENT"
    return "UNKNOWN"

def sig(row):
    """Exact recorded attributes; not proof of a shared execution identity."""
    if type(row) is not dict or not all(k in row for k in FIELDS):
        return None
    if not all(type(row[k]) is str and 0<len(row[k])<=160
               for k in FIELDS if k not in NUMBERS):
        return None
    ns={k:dec(row[k]) for k in NUMBERS}
    if any(n is None for n in ns.values()):
        return None
    if ns["entry_price"]<=0 or ns["exit_price"]<=0:
        return None
    a,b=aware(row["opened_at"]),aware(row["closed_at"])
    if a is None or b is None or a>=b:
        return None
    if row["direction"] not in ("BUY","SELL","LONG","SHORT"):
        return None
    return tuple(ns[k] if k in NUMBERS else row[k] for k in FIELDS)

def groups(rows,fn):
    out=defaultdict(list)
    for idx,r in enumerate(rows):
        k=fn(r)
        if k is not None:
            out[k].append(idx)
    return out

def group_ids(rows,field):
    return groups(rows,lambda r:safe_id(r.get(field)) if type(r) is dict else None)

def row_list(obj,field=None):
    rows=obj.get(field) if field and type(obj) is dict else obj
    require(type(rows) is list and len(rows)<=MAX_ROWS,"ROW_SCHEMA_INVALID")
    return rows

def read_json(root,name):
    require(name in FILES.values(),"SOURCE_NOT_ALLOWLISTED")
    root=Path(root)
    require(root.is_absolute() and root.resolve(strict=True)==root,"ROOT_UNSAFE")
    p=root/name
    def signature(s):
        return (s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns,s.st_ctime_ns)
    for _ in range(3):
        fd=os.open(p,os.O_RDONLY|os.O_CLOEXEC|os.O_NOFOLLOW|os.O_NONBLOCK)
        with os.fdopen(fd,"rb") as f:
            a=os.fstat(f.fileno())
            require(stat.S_ISREG(a.st_mode) and a.st_size<=CAP,"SOURCE_LIMIT")
            raw=f.read(CAP+1)
            b=os.fstat(f.fileno())
        try:
            c=p.stat(follow_symlinks=False)
        except FileNotFoundError:
            continue
        if len(raw)==a.st_size and signature(a)==signature(b)==signature(c):
            def unique(pairs):
                out={}
                for k,v in pairs:
                    require(k not in out,"DUPLICATE_JSON_KEY")
                    out[k]=v
                return out
            def reject(_):
                raise Unqualified("NONFINITE_JSON")
            obj=json.loads(raw,parse_float=Decimal,object_pairs_hook=unique,
                           parse_constant=reject)
            return obj,{"sha256":hashlib.sha256(raw).hexdigest(),
                        "bytes":len(raw),"mtime_ns":a.st_mtime_ns}
    raise Unqualified("SOURCE_CHANGED_DURING_READ")

def time_lineage(v):
    t=aware(v)
    return {"original":v if t is not None else None,
            "utc":t.isoformat() if t is not None else None,
            "valid":t is not None}

def label_lineage(v):
    category=label(v)
    return {"original":v if category!="UNKNOWN" and len(v)<=32 else None,
            "normalized":category}

def timestamp_relation(a,b):
    ta,tb=aware(a),aware(b)
    if ta is None or tb is None:
        return "INVALID_OR_MISSING",None
    if ta==tb:
        return ("EXACT_TEXT" if a==b else "SAME_INSTANT"),0
    d=ta-tb
    return "DIFFERENT_INSTANT",d.days*86400000000+d.seconds*1000000+d.microseconds

def registry_compare(i,r):
    issues=[]; attrs={}
    for k in ("coin","direction","entry_price","exit_price","pnl"):
        a,b=i.get(k),r.get(k)
        if k in NUMBERS:
            a,b=dec(a),dec(b)
        valid=a is not None and b is not None
        if k not in NUMBERS:
            valid=valid and type(a) is str and type(b) is str and bool(a) and bool(b)
        attrs[k]="MATCH" if valid and a==b else "CONFLICT_OR_MISSING"
        if attrs[k]!="MATCH":
            issues.append("REGISTRY_"+k.upper()+"_CONFLICT")
    opened,delta=timestamp_relation(i.get("opened_at"),r.get("opened_at"))
    closed,_=timestamp_relation(i.get("closed_at"),r.get("closed_at"))
    if opened not in ("EXACT_TEXT","SAME_INSTANT"):
        issues.append("OPEN_TIMESTAMP_AUTHORITY_UNRESOLVED")
    if closed not in ("EXACT_TEXT","SAME_INSTANT"):
        issues.append("CLOSE_TIMESTAMP_AUTHORITY_UNRESOLVED")
    a,b=aware(r.get("opened_at")),aware(r.get("closed_at"))
    if a is None or b is None or a>=b:
        issues.append("REGISTRY_DURATION_INVALID")
    x,y=label(i.get("result")),label(r.get("result"))
    if x==y and x in ("WIN","LOSS","BREAKEVEN"):
        outcome="EXACT_FINAL_LABEL" if i.get("result")==r.get("result") else "FINAL_LABEL_ALIAS"
    elif x!=y:
        outcome="PARTIAL_VS_BREAKEVEN" if {x,y}=={"PARTIAL_OR_EXIT_EVENT","BREAKEVEN"} else "OUTCOME_CONFLICT"
        issues.append(outcome)
    else:
        outcome="NONFINAL_OR_UNKNOWN"
        issues.append(outcome)
    return {"attributes":attrs,"opened":opened,"closed":closed,
            "delta_us":delta,"outcome":outcome,"issues":issues}

def trade_refs(row):
    refs=set()
    if type(row) is not dict:
        return refs
    for path in REF_PATHS:
        node=row
        for k in path:
            node=node.get(k) if type(node) is dict else None
        if type(node) is not dict:
            continue
        for field,namespace in REF_FIELDS:
            if safe_id(node.get(field)):
                refs.add((namespace,node[field]))
    return refs

def reconcile_trades(cobj,iobj,robj):
    c,i=row_list(cobj,"trades"),row_list(iobj,"trades")
    require(type(robj) is dict and type(robj.get("trades")) is dict,"REGISTRY_SCHEMA")
    r=robj["trades"]
    require(len(r)<=MAX_ROWS,"REGISTRY_LIMIT")
    mirror=type(cobj) is dict and cobj.get("records")==c
    a,b=groups(c,sig),groups(i,sig)
    ids=group_ids(i,"trade_id")
    counts,reasons,reg,outcomes=Counter(),Counter(),Counter(),Counter()
    buckets,signs=Counter(),Counter()
    cross=0; lo=hi=None
    pairs={}; lineage=[]
    for ci,row in enumerate(c):
        s=sig(row); why=[]
        record={"canonical_index":ci,"intake_index":None,"intake_trade_id":None,
                "registry_key":None,"entry_time_authority":"UNRESOLVED",
                "identity_status":"UNRESOLVED","adaptive_learning_eligible":False}
        if type(row) is dict:
            record["canonical"]={"opened_at":time_lineage(row.get("opened_at")),
                "closed_at":time_lineage(row.get("closed_at")),"result":label_lineage(row.get("result"))}
        if not mirror:
            why.append("CANONICAL_MIRROR_NOT_EQUAL")
        if s is None:
            why.append("INVALID_CANONICAL_ATTRIBUTES")
        elif len(a[s])!=1 or len(b.get(s,[]))!=1:
            why.append("MISSING_OR_AMBIGUOUS_ATTRIBUTE_MATCH")
        else:
            counts["unique_attribute_matches"]+=1
            ii=b[s][0]; ir=i[ii]; tid=safe_id(ir.get("trade_id"))
            if tid is None or len(ids.get(tid,[]))!=1:
                why.append("MISSING_OR_DUPLICATE_INTAKE_ID")
            elif not mirror:
                why.append("PAIR_NOT_USABLE_MIRROR_CONFLICT")
            else:
                counts["distinct_intake_id_pairs"]+=1
                pairs[tid]={"row":ir,"canonical_index":ci,"intake_index":ii,
                            "refs":trade_refs(row)|trade_refs(ir)}
                rr=r.get(tid)
                record.update({"intake_index":ii,"intake_trade_id":tid,
                    "registry_key":tid if type(rr) is dict else None,
                    "intake":{"opened_at":time_lineage(ir.get("opened_at")),
                              "closed_at":time_lineage(ir.get("closed_at")),
                              "result":label_lineage(ir.get("result"))},
                    "identity_status":"ATTRIBUTE_AND_KEY_CANDIDATE_REVIEW_REQUIRED"})
                if type(rr) is not dict:
                    reg["missing_registry_key"]+=1
                    why.append("REGISTRY_KEY_MISSING")
                else:
                    reg["paired_keys"]+=1
                    cmp=registry_compare(ir,rr)
                    reg["open_"+cmp["opened"]]+=1
                    reg["close_"+cmp["closed"]]+=1
                    outcomes[cmp["outcome"]]+=1
                    for k,v in cmp["attributes"].items():
                        reg[k+"_"+v]+=1
                    why.extend(cmp["issues"])
                    if not cmp["issues"]:
                        reg["consistent_normalized_pair"]+=1
                    delta=cmp["delta_us"]
                    if delta is not None:
                        lo=delta if lo is None else min(lo,delta)
                        hi=delta if hi is None else max(hi,delta)
                        d=abs(delta)
                        signs["ZERO" if delta==0 else "INTAKE_LATER" if delta>0 else "INTAKE_EARLIER"]+=1
                        buckets["ZERO" if d==0 else "UP_TO_1S" if d<=1000000 else
                            "UP_TO_5S" if d<=5000000 else "UP_TO_60S" if d<=60000000 else
                            "UP_TO_1H" if d<=3600000000 else "OVER_1H"]+=1
                        t,u=aware(ir["opened_at"]),aware(rr["opened_at"])
                        if t.replace(minute=0,second=0,microsecond=0)!=u.replace(minute=0,second=0,microsecond=0):
                            cross+=1
                    record["registry"]={"opened_at":time_lineage(rr.get("opened_at")),
                        "closed_at":time_lineage(rr.get("closed_at")),
                        "result":label_lineage(rr.get("result")),"comparison":cmp}
                    if cmp["opened"] in ("SAME_INSTANT","EXACT_TEXT"):
                        record["entry_time_authority"]="AGREE_NOT_FILL_PROOF"
                if label(row.get("result")) not in ("WIN","LOSS","BREAKEVEN"):
                    why.append("CANONICAL_LABEL_NOT_FINAL")
                if row["coin"] not in ASSETS:
                    why.append("ASSET_UNMAPPED")
        record["research_status"]="QUARANTINE" if why else "CONSISTENT_RECORD_REVIEW_ONLY"
        record["reasons"]=sorted(set(why))
        lineage.append(record)
        if why:
            counts["quarantined_canonical_rows"]+=1
            reasons.update(set(why))
        else:
            counts["consistent_rows_review_only"]+=1
    return {"canonical_rows":len(c),"intake_rows":len(i),"registry_rows":len(r),
            "canonical_mirror_equal":mirror,"intake_distinct_ids":len(ids),
            "intake_duplicate_id_rows":sum(len(v) for v in ids.values() if len(v)>1),
            "counts":dict(counts),"quarantine_reasons":dict(reasons),
            "registry_comparison":dict(reg),"outcome_comparison":dict(outcomes),
            "opening_delta_intake_minus_registry_us":{"min":lo,"max":hi,
                "sign_counts":dict(signs),"absolute_buckets":dict(buckets),
                "utc_hour_boundary_crossings":cross},
            "identity_namespace_provenance":"INDEPENDENT_REVIEW_REQUIRED",
            "verified_net_accounting_rows":0,"adaptive_learning_eligible_rows":0},pairs,lineage

def audit_lifecycle(rows,pairs):
    rows=row_list(rows)
    opens=[r for r in rows if type(r) is dict and r.get("event_type")=="OPENED"]
    closes=[r for r in rows if type(r) is dict and r.get("event_type")=="CLOSED_RECORDED"]
    a,b=group_ids(opens,"trade_key"),group_ids(closes,"trade_key")
    counts=Counter()
    for k,idx in b.items():
        if len(idx)!=1 or len(a.get(k,[]))!=1:
            counts["missing_or_ambiguous_open_close"]+=len(idx)
            continue
        o,c=opens[a[k][0]],closes[idx[0]]
        if (sig(c) is not None and o.get("coin")==c["coin"] and
            o.get("direction")==c["direction"] and dec(o.get("entry_price"))==dec(c["entry_price"]) and
            aware(o.get("opened_at")) is not None and aware(o["opened_at"])==aware(c["opened_at"])):
            counts["one_to_one_consistent_open_close"]+=1
        else:
            counts["open_close_attribute_conflict"]+=1
    g,h=groups([v["row"] for v in pairs.values()],sig),groups(closes,sig)
    return {"events":len(rows),"open_rows":len(opens),"close_rows":len(closes),
            "distinct_close_keys":len(b),
            "duplicate_close_key_rows":sum(len(v) for v in b.values() if len(v)>1),
            "missing_close_keys":len(closes)-sum(len(v) for v in b.values()),
            "unique_intake_lifecycle_attribute_candidates":sum(
                len(g[k])==len(h[k])==1 for k in g.keys()&h.keys()),
            "raw_intake_key_overlap":sum(len(b[k])==1 for k in pairs.keys()&b.keys()),
            "internal_lifecycle_consistency":dict(counts),
            "cross_namespace_identity_proven":False,"verified_fill_joins":0}

def schema_profile(row):
    found=set(); stack=[(row,"",0)]; nodes=0; truncated=False
    while stack:
        obj,path,depth=stack.pop()
        nodes+=1
        if nodes>12000:
            truncated=True; break
        if depth>=7:
            truncated=truncated or bool(obj) and isinstance(obj,(dict,list))
            continue
        if type(obj) is dict:
            for k,v in obj.items():
                name=k if k in PROFILE_FIELDS or k in CONTAINERS else "*"
                p=path+"."+name if path else name
                if k in PROFILE_FIELDS:
                    found.add((p,type(v).__name__))
                if type(v) in (dict,list):
                    stack.append((v,p,depth+1))
        elif type(obj) is list:
            truncated=truncated or len(obj)>200
            stack.extend((v,path+"[]",depth+1) for v in obj[:200])
    return found,bool(truncated)

def context(row,trade):
    def exact_values(keys,expected):
        vals=[row[k] for k in keys if k in row and row[k] is not None]
        return bool(vals) and all(type(v) is str and v==expected for v in vals)
    if not exact_values(("asset","coin"),trade.get("coin")):
        return "ASSET_MISSING_OR_CONFLICT"
    if not exact_values(("direction","action","baseline_action"),trade.get("direction")):
        return "DIRECTION_MISSING_OR_CONFLICT"
    ts=[aware(row[k]) for k in ("decision_at","decision_timestamp") if k in row]
    if not ts or None in ts or len(set(ts))!=1:
        return "DECISION_TIME_MISSING_OR_CONFLICT"
    if aware(trade.get("opened_at")) is None or ts[0]>aware(trade["opened_at"]):
        return "DECISION_AFTER_ENTRY_OR_INVALID"
    available=[aware(row[k]) for k in ("baseline_known_at","inputs_available_at","known_at") if k in row]
    if not available or None in available:
        return "AVAILABILITY_MISSING_OR_INVALID"
    if any(t>ts[0] for t in available):
        return "AVAILABILITY_AFTER_DECISION"
    return "INTERNALLY_CONSISTENT_UNATTESTED"

def audit_decisions(rows,pairs):
    rows=row_list(rows)
    indices={k:group_ids(rows,k) for k in PRIMARY}
    reverse=group_ids(rows,"trade_id")
    counts,profile,ctx=Counter(),Counter(),Counter()
    for r in rows:
        if type(r) is not dict:
            counts["invalid_records"]+=1; continue
        found,truncated=schema_profile(r)
        profile.update(found)
        counts["schema_profile_truncated_records"]+=int(truncated)
        counts["exact_v2_input_field_set"]+=int(set(r)==V2_FIELDS)
    links=[]
    for tid,pair in pairs.items():
        refs=pair["refs"]; matches=set(); unresolved=False
        for namespace,value in refs:
            hits=indices[namespace].get(value,[])
            if len(hits)!=1:
                unresolved=True
            else:
                matches.add(hits[0])
        rh=reverse.get(tid,[])
        if rh:
            if len(rh)!=1:
                unresolved=True
            else:
                matches.add(rh[0])
        if not refs and not rh:
            counts["no_explicit_reference"]+=1
        elif unresolved or len(matches)!=1:
            counts["missing_or_ambiguous_reference"]+=1
        else:
            idx=next(iter(matches)); record=rows[idx]
            if "trade_id" in record and record["trade_id"]!=tid:
                counts["reverse_reference_conflict"]+=1; continue
            links.append((tid,idx))
    linked=Counter(idx for tid,idx in links)
    for tid,idx in links:
        if linked[idx]!=1:
            counts["shared_decision_candidate"]+=1; continue
        counts["unique_explicit_reference_candidates"]+=1
        ctx[context(rows[idx],pairs[tid]["row"])]+=1
    return {"rows":len(rows),"id_namespaces":{
        k:{"present":sum(len(v) for v in d.values()),"unique":sum(len(v)==1 for v in d.values()),
           "duplicate_rows":sum(len(v) for v in d.values() if len(v)>1)}
        for k,d in indices.items()},"counts":dict(counts),"candidate_context":dict(ctx),
        "field_profile_record_counts":[{"path":p,"type":t,"records":n}
            for (p,t),n in sorted(profile.items(),key=lambda x:(-x[1],x[0]))[:80]],
        "point_in_time_status":"UNATTESTED_SOURCE_AND_QUOTE_JOIN_REQUIRED",
        "qualified_research_rows":0}, {k:{v for v,ix in d.items() if len(ix)==1} for k,d in indices.items()}

def collect(root=ROOT,private=False):
    meta={}
    def get(key):
        obj,m=read_json(root,FILES[key]);meta[key]={"source":FILES[key],**m}
        return obj
    c,i,r=get("canonical"),get("intake"),get("registry")
    historical,pairs,lineage=reconcile_trades(c,i,r)
    del c,i,r
    life=get("lifecycle")
    lifecycle=audit_lifecycle(life,pairs)
    del life
    decisions={}; namespaces={}
    for key,field in (("decision_canonical","records"),("decision_log",None)):
        try:
            obj=get(key)
            try:
                decisions[key],namespaces[key]=audit_decisions(row_list(obj,field),pairs)
            finally:
                del obj
        except (Unqualified,OSError,ValueError,TypeError,KeyError,OverflowError,RecursionError):
            decisions[key]={"status":"SOURCE_UNAVAILABLE_OR_UNQUALIFIED","qualified_research_rows":0}
    overlap={}
    if len(namespaces)==2:
        overlap={k:len(namespaces["decision_canonical"][k]&namespaces["decision_log"][k]) for k in PRIMARY}
    report={"schema":VERSION,"source_snapshots":meta,
            "snapshot_scope":"PER_FILE_STABLE_NOT_GLOBAL_ATOMIC",
            "historical":historical,"lifecycle":lifecycle,"decision_evidence":decisions,
            "unique_decision_id_string_overlap":overlap,
            "overlap_provenance":"STRING_EQUALITY_NOT_SOURCE_AUTHENTICATION",
            "real_data_verdict":"DATA_NOT_QUALIFIED","production_authorized":False,
            "execution_authority":"NONE","files_modified":"NONE"}
    return {"report":report,"private_lineage":lineage,
            "classification":"PRIVATE_LOCAL_RESEARCH_DO_NOT_SHARE"} if private else report

def main():
    p=argparse.ArgumentParser()
    p.add_argument("--private-bundle",action="store_true")
    args=p.parse_args()
    try:
        print(json.dumps(collect(private=args.private_bundle),sort_keys=True,indent=2,allow_nan=False))
        return 0
    except (Unqualified,OSError,ValueError,TypeError,KeyError,OverflowError,RecursionError):
        print(json.dumps({"status":"SOURCE_UNAVAILABLE_OR_UNQUALIFIED",
                          "execution_authority":"NONE","files_modified":"NONE"}))
        return 2

if __name__=="__main__":
    raise SystemExit(main())
