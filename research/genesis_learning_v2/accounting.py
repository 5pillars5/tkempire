"""Canonical ledger accounting inventory and strict normalized fill reconciliation.

No guessing IDs, fees, fill quantities, timestamps, or currency. No raw identifiers
or financial amounts in reports. Inputs require independently reviewed provenance.
"""
from collections import Counter, defaultdict
from decimal import Decimal, localcontext
from core import (ASSETS, Unqualified, require, number, identity, timestamp,
                  require_keys, MAX_INPUT_ROWS)

RESULTS = {"WIN", "LOSS", "BE", "BREAKEVEN", "BREAK_EVEN",
           "PARTIAL", "TP", "TP1", "TP2", "TAKE_PROFIT", "SL", "STOP", "STOP_LOSS"}


def first(row, keys):
    for k in keys:
        v = row.get(k)
        if v is not None and v != "":
            return v
    return None


def asset_of(row):
    v = first(row, ("coin","symbol","asset","ticker","market"))
    if type(v) is not str:
        return "UNMAPPED"
    v = v.upper()
    for suffix in ("/USDC","-USDC","/USD","-USD"):
        v = v.replace(suffix,"")
    return v if v in ASSETS else "UNMAPPED"


def label_of(row):
    raw = first(row, ("result","outcome","status","trade_result"))
    v = raw.strip().upper() if type(raw) is str else ""
    if v in ("WIN","PARTIAL","TP","TP1","TP2","TAKE_PROFIT"):
        return "WIN"
    if v in ("LOSS","SL","STOP","STOP_LOSS"):
        return "LOSS"
    if v in ("BE","BREAKEVEN","BREAK_EVEN"):
        return "BE"
    return "UNKNOWN"


def inventory(rows):
    require(type(rows) is list and len(rows) <= MAX_INPUT_ROWS, "LEDGER_ROWS_INVALID")
    counts = defaultdict(Counter)
    for r in rows:
        if type(r) is not dict:
            counts["UNMAPPED"]["UNKNOWN"] += 1
        else:
            counts[asset_of(r)][label_of(r)] += 1
    return {a: dict(c) for a,c in sorted(counts.items())}


def record_id(row, field):
    try:
        return identity(row.get(field))
    except Unqualified:
        return None


def fill_keys(record):
    result = []
    for k in ("entry_fills","exit_fills"):
        fills = record.get(k)
        if type(fills) is list:
            for f in fills:
                if type(f) is dict:
                    v = record_id(f,"fill_id")
                    if v is not None:
                        result.append(v)
    return result


def match_one(row, evidence, fill_counts, funding_counts):
    require_keys(evidence, ("trade_id","asset","side","currency","kind",
                            "entry_fills","exit_fills","funding_quote",
                            "funding_evidence_id","closed_at"), "ACCOUNTING_FIELDS")
    asset = asset_of(row)
    require(asset in ASSETS and evidence["asset"] == asset, "ASSET_MISMATCH")
    side = first(row,("side","direction"))
    require(type(side) is str and side.upper() in ("BUY","SELL")
            and side.upper() == evidence["side"], "SIDE_MISMATCH")
    # Exact explicit close timestamp; no fallback to created_at.
    require(timestamp(row.get("closed_at")) == timestamp(evidence["closed_at"]),
            "CLOSE_TIME_MISMATCH")
    opened = timestamp(row.get("opened_at"))
    closed = timestamp(evidence["closed_at"])
    require(opened < closed, "CLOSE_TIME_INVALID")
    require(evidence["currency"] in ("USD","USDC","USDT"), "CURRENCY_UNVERIFIED")
    require(row.get("quote_currency") == evidence["currency"], "CURRENCY_MISMATCH")
    require(evidence["kind"] in ("REALIZED","PAPER_MODELLED"), "ACCOUNTING_KIND")
    funding_id = identity(evidence["funding_evidence_id"])
    require(funding_counts[funding_id] == 1, "FUNDING_ID_REUSED")
    funding = number(evidence["funding_quote"])
    entry, exit_ = evidence["entry_fills"], evidence["exit_fills"]
    require(type(entry) is list and type(exit_) is list and
            0 < len(entry) <= 1000 and 0 < len(exit_) <= 1000, "FILL_COUNT")
    totals, quantities, times, fees = [], [], [], Decimal(0)
    with localcontext() as ctx:
        ctx.prec = 80
        for group in (entry,exit_):
            qsum, value, ts = Decimal(0),Decimal(0),[]
            for f in group:
                require_keys(f, ("fill_id","at","quantity","price","fee_quote"),
                             "FILL_FIELDS")
                fid = identity(f["fill_id"])
                require(fill_counts[fid] == 1, "FILL_ID_REUSED")
                t = timestamp(f["at"])
                require(opened <= t <= closed, "FILL_TIME")
                q,p = number(f["quantity"],positive=True),number(f["price"],positive=True)
                fee = number(f["fee_quote"],nonnegative=True)
                qsum += q
                value += q*p
                fees += fee
                ts.append(t)
            totals.append(value)
            quantities.append(qsum)
            times.append(ts)
        require(quantities[0] == quantities[1], "QUANTITY_MISMATCH")
        # v2 only supports complete noninterleaved round trips.
        require(max(times[0]) <= min(times[1]) and max(times[1]) == closed,
                "FILL_ORDER_OR_CLOSE_MISMATCH")
        gross = totals[1]-totals[0] if side.upper()=="BUY" else totals[0]-totals[1]
        net = gross-fees+funding  # funding signed cashflow, explicit evidence
    label = "WIN" if net > 0 else "LOSS" if net < 0 else "BE"
    return evidence["kind"],label,label_of(row)


def reconcile(rows, evidence, *, canonical_id_field):
    require(canonical_id_field in ("trade_id","trade_key","id"), "ID_FIELD_UNAPPROVED")
    require(type(rows) is list and type(evidence) is list
            and max(len(rows),len(evidence)) <= MAX_INPUT_ROWS, "LEDGER_ROWS_INVALID")
    groups, matches = defaultdict(list),defaultdict(list)
    missing, invalid_evidence = 0,0
    fill_counts, funding_counts = Counter(),Counter()
    for r in rows:
        tid = record_id(r,canonical_id_field) if type(r) is dict else None
        if tid is None:
            missing += 1
        else:
            groups[tid].append(r)
    for e in evidence:
        if type(e) is not dict:
            invalid_evidence += 1
            continue
        fill_counts.update(fill_keys(e))
        fid = record_id(e,"funding_evidence_id")
        if fid is not None:
            funding_counts[fid] += 1
        tid = record_id(e,"trade_id")
        if tid is None:
            invalid_evidence += 1
        else:
            matches[tid].append(e)
    counts = Counter({"MISSING_CANONICAL_ID":missing,
                      "INVALID_ACCOUNTING_ROWS":invalid_evidence,
                      "ORPHAN_ACCOUNTING_ROWS":sum(len(v) for k,v in matches.items() if k not in groups)})
    by_asset = defaultdict(Counter)
    for tid,g in groups.items():
        if len(g)!=1:
            counts["AMBIGUOUS_CANONICAL_ROWS"] += len(g)
            continue
        e = matches.get(tid,[])
        if len(e)!=1:
            counts["NO_UNIQUE_ACCOUNTING_MATCH"] += 1
            continue
        try:
            kind,net_label,old_label = match_one(g[0],e[0],fill_counts,funding_counts)
        except Unqualified as exc:
            counts[exc.args[0]] += 1
            continue
        counts[kind+"_ACCOUNTING_MATCH"] += 1
        counts["LABEL_MISMATCH" if net_label != old_label else "LABEL_MATCH"] += 1
        by_asset[asset_of(g[0])][kind+":"+net_label] += 1
    return {"canonical_rows":len(rows), "raw_inventory":inventory(rows),
            "counts":dict(counts), "net_label_counts":{k:dict(v) for k,v in by_asset.items()},
            "provenance":"INDEPENDENT_FILL_SOURCE_REVIEW_REQUIRED",
            "risk_policy_changed":False,"execution_authority":"NONE"}
