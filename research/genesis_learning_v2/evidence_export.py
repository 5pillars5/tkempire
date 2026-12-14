#!/usr/bin/env python3
"""Read-only evidence bundle. Stdout only; no engine import, keys or network.
Run only by authorized operator; --bundle output is private, never commit it.
No claims of verified fills or complete research coverage from mere file presence.
"""
import argparse
from collections import Counter, defaultdict
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess

ROOT = Path("/root/tkempire")
ARCHIVE = Path("/var/lib/genesis-trade-collector")
ASSETS = "ADA APT ARB AVAX BNB BTC DOGE DOT ETH INJ LINK OP SOL TIA XRP".split()
HOUR = 3600000
CAP = 4*1024*1024
ID = re.compile(r"[A-Za-z0-9_.:-]{1,160}")
NUM = re.compile(r"-?[0-9]+(?:\.[0-9]{1,18})?")
SHA = re.compile(r"[a-f0-9]{64}")
IDENTITIES = ("trade_id","trade_key","id","decision_id")
PINS = {
    "bot.py":"6c3409c36a369aba1d0e6b9492acbcafa7abe8d6b88d06671fc5ab8729f6596d",
    "confidence_engine.py":"cdf4e5d47903fa63ee5e20c0d06f90ad9bdfb419a15a33d7b637afa9af2cfdcd",
    "online_learning_runtime.py":"186d8941ee7da46707f7eefa9627933c8d6fa27d4feab4ba62cb033358360925",
    "canonical_coin_risk_v1.py":"fe0bd411d8d79dbd0baa77aadf530ccee4b401c2c3a3e0c34aa763140e65f3bc",
    "execution_config.py":"15b97ef972fe8b3d914b9a292a2fe6a0435ed89f0e73f4f606b43a03ae1400b1",
}
ACCOUNT_FIELDS = {"trade_id","asset","side","currency","kind","entry_fills",
                  "exit_fills","funding_quote","funding_evidence_id","closed_at"}
FILL_FIELDS = {"fill_id","at","quantity","price","fee_quote"}
DECISION_FIELDS = {"asset","decision_at","baseline_known_at","baseline_action",
                   "baseline_config_sha256","candles","entry","exit",
                   "carry_buy_bps","carry_sell_bps","carry_known_at"}


def require(ok, code):
    if not ok:
        raise ValueError(code)


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def no_duplicates(pairs):
    obj={}
    for k,v in pairs:
        require(k not in obj,"DUPLICATE_JSON_KEY")
        obj[k]=v
    return obj


def parse(raw):
    def reject(_):
        raise ValueError("NONFINITE_JSON")
    return json.loads(raw,object_pairs_hook=no_duplicates,parse_constant=reject)


def read(base, relative, cap=CAP):
    base=Path(base).resolve(strict=True)
    p=base/relative
    require(p.parent.resolve()==p.parent and p.is_relative_to(base),
            "UNSAFE_PATH")
    fd=os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
    try:
        a=os.fstat(fd)
        require(stat.S_ISREG(a.st_mode) and a.st_size<=cap,"UNSAFE_SIZE_OR_TYPE")
        with os.fdopen(os.dup(fd),"rb") as f:
            raw=f.read(cap+1)
        b=os.fstat(fd)
        def sig(s):
            return (s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns,s.st_ctime_ns)
        require(len(raw)==a.st_size and sig(a)==sig(b),"SOURCE_CHANGED")
        return raw,{"sha256":digest(raw),"bytes":len(raw),"mtime_ns":a.st_mtime_ns}
    finally:
        os.close(fd)


def safe_id(v):
    return v if type(v) is str and ID.fullmatch(v) else None


def instant(v):
    if type(v) is not str:
        return None
    try:
        t=datetime.fromisoformat(v.replace("Z","+00:00"))
        return t.astimezone(timezone.utc).isoformat() if t.tzinfo else None
    except (ValueError,OverflowError):
        return None


def first(row, fields):
    return next((row[k] for k in fields if row.get(k) not in (None,"")),None)


def coin(row):
    v=first(row,("coin","symbol","asset","ticker","market"))
    if type(v) is not str:
        return "UNMAPPED"
    v=v.upper()
    for suffix in ("/USDC","-USDC","/USD","-USD"):
        v=v.replace(suffix,"")
    return v if v in ASSETS else "UNMAPPED"


def outcome(row):
    v=first(row,("result","outcome","status","trade_result"))
    v=v.strip().upper() if type(v) is str else ""
    if v in ("WIN","PARTIAL","TP","TP1","TP2","TAKE_PROFIT"):
        return "WIN"
    if v in ("LOSS","SL","STOP","STOP_LOSS"):
        return "LOSS"
    if v in ("BE","BREAKEVEN","BREAK_EVEN"):
        return "BE"
    return "UNKNOWN"


def canonical(row):
    # Preserve each exact identity namespace. No fuzzy, date/asset or invented joins.
    if type(row) is not dict:
        return {"coin":"UNMAPPED","result":"UNKNOWN"}
    r={"coin":coin(row),"result":outcome(row)}
    for k in IDENTITIES:
        if safe_id(row.get(k)):
            r[k]=row[k]
    for k in ("opened_at","closed_at"):
        if instant(row.get(k)):
            r[k]=instant(row[k])
    side=first(row,("side","direction"))
    if type(side) is str and side.upper() in ("BUY","SELL"):
        r["side"]=side.upper()
    if row.get("quote_currency") in ("USD","USDC","USDT"):
        r["quote_currency"]=row["quote_currency"]
    return r


def account_candidate(row):
    # Only an already explicit normalized record; never create fills or infer zero fees.
    if type(row) is not dict or not ACCOUNT_FIELDS.issubset(row):
        return None
    r={k:row[k] for k in ACCOUNT_FIELDS}
    if (not safe_id(r["trade_id"]) or not safe_id(r["funding_evidence_id"])
            or r["asset"] not in ASSETS or r["side"] not in ("BUY","SELL")
            or r["currency"] not in ("USD","USDC","USDT")
            or r["kind"] not in ("REALIZED","PAPER_MODELLED")
            or not instant(r["closed_at"])):
        return None
    def numeric(v):
        return type(v) is str and len(v)<=48 and NUM.fullmatch(v) is not None
    if not numeric(r["funding_quote"]):
        return None
    for k in ("entry_fills","exit_fills"):
        fs=r[k]
        if type(fs) is not list or not 0<len(fs)<=1000:
            return None
        if any(type(f) is not dict or set(f)!=FILL_FIELDS
               or not safe_id(f["fill_id"]) or not instant(f["at"])
               or not all(numeric(f[v]) for v in ("quantity","price","fee_quote"))
               for f in fs):
            return None
    return r


def row_list(obj, key):
    rows=obj if type(obj) is list else obj.get(key) if type(obj) is dict else None
    require(type(rows) is list and len(rows)<=200000,"ROW_SCHEMA")
    return rows


def inventory(rows, lifecycle):
    result=defaultdict(Counter)
    fields=Counter()
    identity_stats={}
    for r in rows:
        result[r["coin"]][r["result"]]+=1
        fields.update(r.keys())
    for k in IDENTITIES:
        c=Counter(r[k] for r in rows if k in r)
        l=Counter(r[k] for r in lifecycle if type(r) is dict and safe_id(r.get(k))
                  and r.get("event_type")=="CLOSED_RECORDED")
        identity_stats[k]={"present":sum(c.values()),"distinct":len(c),
                           "duplicate_rows":sum(n for n in c.values() if n>1),
                           "unique_exact_lifecycle_close_matches":sum(
                               c[v]==l[v]==1 for v in c.keys() & l.keys())}
    return {"rows":len(rows),"labels_by_asset":{k:dict(v) for k,v in sorted(result.items())},
            "field_presence":dict(fields),"identities":identity_stats,
            "complete_accounting_join_fields":sum(
                all(k in r for k in ("coin","result","opened_at","closed_at","side","quote_currency"))
                and r["coin"] in ASSETS and any(k in r for k in IDENTITIES[:3]) for r in rows)}


def verified_hour(base, asset, key, now_ms):
    raw,meta=read(base,Path("attestations")/asset/(key+".json"),65536)
    att=parse(raw)
    h=int(datetime.strptime(key,"%Y-%m-%dT%H").replace(tzinfo=timezone.utc).timestamp()*1000)
    require(type(att) is dict and att.get("venue")=="hyperliquid"
            and att.get("asset")==asset and att.get("start_ms")==h
            and att.get("end_ms")==h+HOUR and att.get("verified") is True
            and att.get("gaps")==[] and type(att.get("known_ms")) is int
            and h+HOUR<=att["known_ms"]<=now_ms
            and type(att.get("trade_lines")) is int and 0<=att["trade_lines"]<=100000
            and type(att.get("sha256")) is str and SHA.fullmatch(att["sha256"]),
            "ATTESTATION_NOT_VERIFIED")
    n=att["trade_lines"]
    try:
        body,_=read(base,Path("trades")/asset/(key+".jsonl"))
    except FileNotFoundError:
        require(n==0,"TRADE_FILE_MISSING")
        body=b""
    lines=body.splitlines(keepends=True)[:n]
    require(len(lines)==n and all(x.endswith(b"\n") for x in lines)
            and digest(b"".join(lines))==att["sha256"],"ATTESTED_PREFIX_HASH")
    seen={}
    for ln in lines:
        t=parse(ln)
        require(type(t) is dict and set(t)=={"venue","asset","event_ms","received_ms","tid","price","size"}
                and t["venue"]=="hyperliquid" and t["asset"]==asset
                and type(t["tid"]) is int and t["tid"]>=0
                and type(t["event_ms"]) is int and h<=t["event_ms"]<h+HOUR
                and type(t["received_ms"]) is int
                and t["event_ms"]-1000<=t["received_ms"]<=att["known_ms"]
                and all(type(t[k]) is str and len(t[k])<=48 and NUM.fullmatch(t[k])
                        and not t[k].startswith("-") and any(c in "123456789" for c in t[k])
                        for k in ("price","size")),"TRADE_ROW_INVALID")
        v=(t["event_ms"],t["price"],t["size"])
        require(t["tid"] not in seen or seen[t["tid"]]==v,"CONFLICTING_TRADE_ID")
        seen[t["tid"]]=v
    return {"asset":asset,"hour":key,"start_ms":h,"end_ms":h+HOUR,
            "known_ms":att["known_ms"],"prefix_sha256":att["sha256"],
            "attestation_sha256":meta["sha256"],"trade_lines":n,
            "distinct_tids_within_hour":len(seen),
            "known_by_hour_plus_5m":att["known_ms"]<=h+HOUR+300000,
            "prefix_verified":True}


def archive_report(root, now_ms, hours=3):
    # Bounded recent sample: 15 assets x 3 hours, max 4 MiB per tape file.
    # The archive is trade tape, not quote or fee evidence.
    root=Path(root)
    try:
        target=root.resolve(strict=True)
        if root==ARCHIVE:
            require(target in (ARCHIVE,Path("/var/lib/private/genesis-trade-collector")),
                    "ARCHIVE_ROOT_UNEXPECTED")
        out={"status":"RECENT_SAMPLE_ONLY","assets":{},"hours_checked_per_asset":hours,
             "source_kind":"TRADE_TAPE_NOT_BID_ASK","full_campaign_coverage_verified":False}
        latest=(now_ms//HOUR)*HOUR
        for asset in ASSETS:
            rows=[]
            for i in range(hours,0,-1):
                key=datetime.fromtimestamp((latest-i*HOUR)/1000,timezone.utc).strftime("%Y-%m-%dT%H")
                try:
                    rows.append(verified_hour(target,asset,key,now_ms))
                except (ValueError,OSError,TypeError,KeyError,OverflowError):
                    rows.append({"asset":asset,"hour":key,"prefix_verified":False,
                                 "status":"MISSING_OR_UNVERIFIED"})
            out["assets"][asset]={"verified_hours":sum(r["prefix_verified"] for r in rows),
                                   "hours":rows}
        return out
    except (OSError,ValueError):
        return {"status":"ARCHIVE_UNAVAILABLE","full_campaign_coverage_verified":False}


def candidates(root):
    # Metadata only, bounded traversal. No secrets, environment or private order files.
    base=root/"data"
    result=[]
    visited=0
    for current,dirs,files in os.walk(base,followlinks=False):
        dirs[:]=sorted(d for d in dirs if not d.startswith(".")
                       and not re.search(r"secret|credential|wallet|token|key|backup",d,re.I))[:100]
        for name in sorted(files):
            visited+=1
            if visited>10000:
                return {"truncated":True,"candidates":result}
            if not (name.endswith((".json",".jsonl")) and
                    re.search(r"decision|candle|quote|book|baseline|learning|fill|fee|canonical|lifecycle|collector|market",name,re.I)):
                continue
            if re.search(r"secret|credential|wallet|token|key|account|order",name,re.I):
                continue
            p=Path(current)/name
            try:
                s=p.lstat()
                if stat.S_ISREG(s.st_mode):
                    result.append({"path":str(p.relative_to(root)),"bytes":s.st_size,"mtime_ns":s.st_mtime_ns})
            except OSError:
                pass
            if len(result)>=200:
                return {"truncated":True,"candidates":result}
    return {"truncated":False,"candidates":result}


def collect(root=ROOT, archive=ARCHIVE, now_ms=None):
    root=Path(root)
    now_ms=int(datetime.now(timezone.utc).timestamp()*1000) if now_ms is None else now_ms
    source_meta={}
    def fetch(path, key, required=False):
        try:
            raw,meta=read(root,Path(path),16*1024*1024)
            obj=parse(raw)
            rows=row_list(obj,key)
            source_meta[path]={**meta,"status":"READ","rows":len(rows)}
            return rows
        except (ValueError,OSError,TypeError,KeyError,OverflowError):
            source_meta[path]={"status":"UNAVAILABLE_OR_INVALID"}
            if required:
                raise ValueError("CANONICAL_LEDGER_UNAVAILABLE") from None
            return []
    led="data/genesis/canonical_closed_trades.json"
    life="data/genesis/trade_lifecycle_ledger.json"
    rows=fetch(led,"trades",required=True)
    lifecycle=fetch(life,"events")
    normalized=[canonical(r) for r in rows]
    explicit=[]
    origins=Counter()
    for name,group in ((led,rows),(life,lifecycle)):
        for r in group:
            a=account_candidate(r)
            if a is not None:
                explicit.append(a)
                origins[name]+=1
    pins={}
    for path,expected in PINS.items():
        try:
            _,meta=read(root,Path(path),CAP)
            pins[path]={**meta,"match":meta["sha256"]==expected}
        except (OSError,ValueError):
            pins[path]={"status":"UNAVAILABLE","match":False}
    try:
        _,config=read(root,Path("data/execution_config.json"))
    except (OSError,ValueError):
        config={"status":"UNAVAILABLE"}
    report={"schema":"GENESIS_LEARNING_V2_EXPORT_V1","checked_at_ms":now_ms,
            "source_meta":source_meta,"baseline_source_pins":pins,"config_file":config,
            "canonical":inventory(normalized,lifecycle),
            "explicit_accounting_candidates":len(explicit),"accounting_candidate_origins":dict(origins),
            "accounting_status":"CANDIDATES_REQUIRE_RECONCILIATION" if explicit else "NO_EXPLICIT_MATCHED_FILL_EVIDENCE",
            "archive":archive_report(archive,now_ms),
            "point_in_time_status":"NOT_QUALIFIED_MISSING_ATTESTED_BASELINE_QUOTE_JOIN",
            "research_rows_exported":0,"source_inventory":candidates(root),
            "execution_authority":"NONE","vps_files_modified":"NONE"}
    return {"report":report,"canonical_rows":normalized,"accounting_candidates":explicit,
            "research_rows":[]}


def main():
    p=argparse.ArgumentParser()
    p.add_argument("--bundle",action="store_true",help="private normalized rows plus aggregate evidence")
    args=p.parse_args()
    try:
        out=collect()
        # No raw service configuration, credentials or journal messages.
        s=subprocess.run(["systemctl","show","genesis-trade-collector.service","-p","LoadState",
                          "-p","ActiveState","-p","SubState","-p","MainPID","-p","NRestarts"],
                         capture_output=True,text=True,timeout=5)
        out["report"]["collector_service"]={k:v for k,_,v in
            (l.partition("=") for l in s.stdout.splitlines()) if k in
            ("LoadState","ActiveState","SubState","MainPID","NRestarts")}
        print(json.dumps(out if args.bundle else out["report"],sort_keys=True,indent=2,allow_nan=False))
        return 0
    except (OSError,ValueError,TypeError,KeyError,OverflowError,subprocess.TimeoutExpired):
        print(json.dumps({"status":"EXPORT_NOT_QUALIFIED","execution_authority":"NONE",
                          "vps_files_modified":"NONE"}))
        return 2


if __name__=="__main__":
    raise SystemExit(main())
