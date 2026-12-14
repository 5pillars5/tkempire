"""Prospective Genesis decision-to-outcome provenance v1.

Pure offline protocol/validator. No collection, service, execution, network,
production imports, policy changes or writes. A digest is not authentication.
"""
from collections import Counter, defaultdict
from datetime import datetime, timezone, timedelta
from decimal import Decimal, localcontext
import hashlib
import json
import re

VERSION="GENESIS_DECISION_OUTCOME_PROVENANCE_V1"
ASSETS=tuple("ADA APT ARB AVAX BNB BTC DOGE DOT ETH INJ LINK OP SOL TIA XRP".split())
HOUR=3600000
DAY=24*HOUR
MAX_EVENTS=250000
ZERO="0"*64
HEX=re.compile(r"[a-f0-9]{64}")
ID=re.compile(r"[A-Za-z0-9_.:/-]{1,160}")
DEC=re.compile(r"-?[0-9]+(?:\.[0-9]{1,18})?")
ROLES={"CANDLE":"market","QUOTE":"market","DECISION":"baseline",
       "MARKOUT":"research","POSITION":"execution","FILL":"execution",
       "FUNDING":"execution","CLOSE":"execution","GAP":"monitor"}

class Unqualified(ValueError):
    pass

def need(ok,reason):
    if not ok:
        raise Unqualified(reason)

def fields(obj,names):
    need(type(obj) is dict and set(obj)==set(names.split()),"SCHEMA_FIELDS")

def digest(obj):
    return hashlib.sha256(json.dumps(obj,sort_keys=True,separators=(",",":"),
        ensure_ascii=True,allow_nan=False).encode()).hexdigest()

def pin(s):
    need(type(s) is str and HEX.fullmatch(s) is not None,"HASH_INVALID")
    return s

def ident(s):
    need(type(s) is str and ID.fullmatch(s) is not None,"IDENTITY_INVALID")
    return s

def ms(n):
    need(type(n) is int and 0<n<4102444800000,"CLOCK_INVALID")
    return n

def number(s,positive=False,nonnegative=False):
    need(type(s) is str and len(s)<=48 and DEC.fullmatch(s),"NUMBER_INVALID")
    n=Decimal(s)
    need(n.is_finite() and abs(n)<=Decimal("1e12"),"NUMBER_RANGE")
    need(not positive or n>0,"NUMBER_NOT_POSITIVE")
    need(not nonnegative or n>=0,"NUMBER_NEGATIVE")
    return n

def plan_check(p):
    fields(p,"schema campaign_id frozen_ms start_ms end_ms baseline_config_sha256 sources markets")
    need(p["schema"]==VERSION,"PLAN_VERSION")
    ident(p["campaign_id"]); pin(p["baseline_config_sha256"])
    f,s,e=map(ms,(p["frozen_ms"],p["start_ms"],p["end_ms"]))
    need(f<s<e and s%DAY==e%DAY==0 and DAY<=e-s<=180*DAY,"PLAN_WINDOW")
    need(type(p["sources"]) is dict and set(p["sources"])==set(ROLES.values()),"SOURCE_ROLES")
    for k,v in p["sources"].items():
        fields(v,"producer_id source_sha256")
        ident(v["producer_id"]);pin(v["source_sha256"])
    need(type(p["markets"]) is dict and set(p["markets"])==set(ASSETS),"MARKET_UNIVERSE")
    for a,m in p["markets"].items():
        fields(m,"venue instrument quote_currency")
        need(m["venue"] in ("HYPERLIQUID_PERP","BINANCE_US_SPOT"),"VENUE")
        ident(m["instrument"])
        need(m["quote_currency"] in ("USD","USDC","USDT"),"CURRENCY")
    market_keys=[(m["venue"],m["instrument"]) for m in p["markets"].values()]
    need(len(set(market_keys))==len(ASSETS),"MARKET_DUPLICATE")
    return digest(p)

def decision_id(plan_hash,asset,slot):
    return digest({"plan_sha256":plan_hash,"asset":asset,"slot_ms":slot})

def event_hash(e):
    return digest({k:v for k,v in e.items() if k!="sha256"})

def seal(plan,seq,prev,kind,asset,event_ms,received_ms,committed_ms,source_event_id,payload):
    """Pure construction helper; NOT a clock, durable writer or attestor."""
    ph=plan_check(plan)
    role=ROLES[kind]; source=plan["sources"][role]; market=plan["markets"][asset]
    e={"schema":VERSION,"plan_sha256":ph,"sequence":seq,"previous_sha256":prev,
       "kind":kind,"asset":asset,"venue":market["venue"],"instrument":market["instrument"],
       "event_ms":event_ms,"received_ms":received_ms,"committed_ms":committed_ms,
       "producer_id":source["producer_id"],"source_sha256":source["source_sha256"],
       "source_event_id":source_event_id,"payload":payload}
    return {**e,"sha256":event_hash(e)}

def replay(plan,events,checkpoint):
    """Verify a supplied immutable-prefix claim against an external expected tip.

    External signed/time-attested checkpoint and actual source authenticity are
    required separately. Even a structurally valid replay has no authority.
    """
    ph=plan_check(plan)
    fields(checkpoint,"plan_sha256 event_count tip_sha256")
    need(checkpoint["plan_sha256"]==ph,"CHECKPOINT_PLAN")
    pin(checkpoint["tip_sha256"])
    need(type(events) is list and 0<len(events)<=MAX_EVENTS,"EVENT_COUNT")
    need(type(checkpoint["event_count"]) is int and checkpoint["event_count"]==len(events),"CHECKPOINT_COUNT")
    previous=ZERO; commit=0; seen=set(); refs={}
    decisions={}; slots=set(); markouts={}; positions={}; trade_keys=set()
    fills=defaultdict(list); funding={}; closed=set(); gaps=0
    counts=Counter(); labels=Counter()
    def reference(h,kind,e):
        pin(h)
        r=refs.get(h)
        need(r is not None and r["kind"]==kind,"REFERENCE_MISSING_OR_KIND")
        need((r["asset"],r["venue"],r["instrument"])==(e["asset"],e["venue"],e["instrument"]),"REFERENCE_MARKET")
        return r
    for seq,e in enumerate(events,1):
        fields(e,"schema plan_sha256 sequence previous_sha256 kind asset venue instrument event_ms received_ms committed_ms producer_id source_sha256 source_event_id payload sha256")
        need(e["schema"]==VERSION and e["plan_sha256"]==ph,"EVENT_PLAN")
        need(type(e["sequence"]) is int and e["sequence"]==seq and e["previous_sha256"]==previous,"CHAIN_SEQUENCE")
        need(pin(e["sha256"])==event_hash(e),"EVENT_HASH")
        k,a=e["kind"],e["asset"]
        need(type(k) is str and k in ROLES and type(a) is str and a in ASSETS,"EVENT_KIND_OR_ASSET")
        src=plan["sources"][ROLES[k]]; market=plan["markets"][a]
        need(e["producer_id"]==src["producer_id"] and e["source_sha256"]==src["source_sha256"],"SOURCE_PIN")
        need(e["venue"]==market["venue"] and e["instrument"]==market["instrument"],"MARKET_PIN")
        t,r,c=map(ms,(e["event_ms"],e["received_ms"],e["committed_ms"]))
        need(t<=r<=c and commit<=c and c-t<=60000,"CLOCK_ORDER_OR_LATENCY")
        need(plan["start_ms"]-12*HOUR<=t<plan["end_ms"]+DAY,"EVENT_WINDOW")
        key=(e["producer_id"],e["venue"],e["instrument"],ident(e["source_event_id"]))
        need(key not in seen,"SOURCE_EVENT_DUPLICATE")
        seen.add(key)
        p=e["payload"]
        if k=="CANDLE":
            fields(p,"close")
            need(t%HOUR==0,"CANDLE_ALIGNMENT"); number(p["close"],positive=True)
        elif k=="QUOTE":
            fields(p,"bid ask")
            b,x=number(p["bid"],positive=True),number(p["ask"],positive=True)
            need(b<=x and x/b<=Decimal("1.10"),"QUOTE_SPREAD")
        elif k=="DECISION":
            fields(p,"decision_id slot_ms baseline_action baseline_known_ms baseline_config_sha256 baseline_inputs_sha256 candle_refs")
            slot=ms(p["slot_ms"])
            need(t==slot and plan["start_ms"]<=slot<plan["end_ms"] and slot%HOUR==300000,"DECISION_SLOT")
            did=decision_id(ph,a,slot)
            need(p["decision_id"]==did and did not in decisions and (a,slot) not in slots,"DECISION_ID_OR_DUPLICATE")
            need(p["baseline_action"] in ("NONE","BUY","SELL"),"BASELINE_ACTION")
            need(p["baseline_config_sha256"]==plan["baseline_config_sha256"],"CONFIG_PIN")
            pin(p["baseline_inputs_sha256"])
            known=ms(p["baseline_known_ms"])
            need(slot-60000<=known<=slot,"BASELINE_LOOKAHEAD")
            cr=p["candle_refs"]
            need(type(cr) is list and len(cr)==12,"CANDLE_COUNT")
            for i,h in enumerate(cr):
                ce=reference(h,"CANDLE",e)
                need(ce["event_ms"]==slot-300000-(11-i)*HOUR and ce["committed_ms"]<=slot,"CANDLE_TIME_OR_LOOKAHEAD")
            decisions[did]=e;slots.add((a,slot))
        elif k=="MARKOUT":
            fields(p,"decision_ref entry_quote_ref exit_quote_ref carry_buy_bps carry_sell_bps carry_known_ms")
            d=reference(p["decision_ref"],"DECISION",e);did=d["payload"]["decision_id"]
            need(did not in markouts,"MARKOUT_DUPLICATE")
            q0=reference(p["entry_quote_ref"],"QUOTE",e);q1=reference(p["exit_quote_ref"],"QUOTE",e)
            slot=d["event_ms"]
            need(d["committed_ms"]<q0["event_ms"]<=slot+60000,"ENTRY_AFTER_DURABLE_DECISION")
            need(slot+1800000<=q1["event_ms"]<=slot+1860000,"EXIT_HORIZON")
            carry=ms(p["carry_known_ms"])
            need(q1["committed_ms"]<=t and slot+1800000<=carry<=t<=slot+1920000,"MARKOUT_CHRONOLOGY")
            for name in ("carry_buy_bps","carry_sell_bps"):
                need(number(p[name],nonnegative=True)<=1000,"CARRY_RANGE")
            markouts[did]=e
        elif k=="POSITION":
            fields(p,"decision_ref position_id evidence_kind side quote_currency")
            d=reference(p["decision_ref"],"DECISION",e)
            pid=ident(p["position_id"]); dk=d["payload"]["decision_id"]
            need(pid not in positions and dk not in trade_keys,"POSITION_DUPLICATE")
            need(p["evidence_kind"] in ("REALIZED","PAPER_MODELLED"),"EVIDENCE_KIND")
            need(p["side"] in ("BUY","SELL") and p["side"]==d["payload"]["baseline_action"],"POSITION_SIDE")
            need(p["quote_currency"]==market["quote_currency"] and t>=d["committed_ms"],"POSITION_CURRENCY_OR_TIME")
            positions[pid]=e;trade_keys.add(dk)
        elif k=="FILL":
            fields(p,"position_ref fill_id phase quantity price fee_quote currency evidence_kind")
            pos=reference(p["position_ref"],"POSITION",e);pp=pos["payload"];pid=pp["position_id"]
            need(pid not in closed and t>=pos["event_ms"],"FILL_POSITION_TIME")
            need(p["currency"]==pp["quote_currency"] and p["evidence_kind"]==pp["evidence_kind"],"FILL_KIND_OR_CURRENCY")
            need(p["phase"] in ("ENTRY","EXIT"),"FILL_PHASE")
            fid=ident(p["fill_id"])
            need(fid==e["source_event_id"],"FILL_ID_BINDING")
            need(len(fills[pid])<2000,"FILL_LIMIT")
            number(p["quantity"],positive=True);number(p["price"],positive=True);number(p["fee_quote"],nonnegative=True)
            fills[pid].append(e)
        elif k=="FUNDING":
            fields(p,"position_ref funding_id cashflow_quote currency evidence_kind")
            pos=reference(p["position_ref"],"POSITION",e);pp=pos["payload"];pid=pp["position_id"]
            need(pid not in funding and pid not in closed and t>=pos["event_ms"],"FUNDING_DUPLICATE_OR_TIME")
            need(ident(p["funding_id"])==e["source_event_id"],"FUNDING_ID_BINDING")
            need(p["currency"]==pp["quote_currency"] and p["evidence_kind"]==pp["evidence_kind"],"FUNDING_KIND_OR_CURRENCY")
            number(p["cashflow_quote"]);funding[pid]=e
        elif k=="CLOSE":
            fields(p,"position_ref fill_refs funding_ref")
            pos=reference(p["position_ref"],"POSITION",e);pp=pos["payload"];pid=pp["position_id"]
            need(pid not in closed and pid in funding,"CLOSE_DUPLICATE_OR_FUNDING_MISSING")
            fr=p["fill_refs"]
            need(type(fr) is list and 2<=len(fr)<=2000 and all(type(x) is str for x in fr),"FILL_REFS")
            need(len(set(fr))==len(fr) and set(fr)=={x["sha256"] for x in fills[pid]},"FILL_SET_INCOMPLETE")
            fu=reference(p["funding_ref"],"FUNDING",e)
            need(fu is funding[pid] and fu["event_ms"]<=t,"FUNDING_LINK")
            ent=[x for x in fills[pid] if x["payload"]["phase"]=="ENTRY"]
            ext=[x for x in fills[pid] if x["payload"]["phase"]=="EXIT"]
            need(bool(ent) and bool(ext) and max(x["event_ms"] for x in ent)<=min(x["event_ms"] for x in ext)
                 and max(x["event_ms"] for x in ext)<=t,"FILL_ORDER")
            with localcontext() as ctx:
                ctx.prec=80
                def totals(fs):
                    return (sum(number(x["payload"]["quantity"]) for x in fs),
                        sum(number(x["payload"]["quantity"])*number(x["payload"]["price"]) for x in fs),
                        sum(number(x["payload"]["fee_quote"]) for x in fs))
                q0,v0,f0=totals(ent);q1,v1,f1=totals(ext)
                need(q0==q1,"QUANTITY_NOT_FLAT")
                net=(v1-v0 if pp["side"]=="BUY" else v0-v1)-f0-f1+number(fu["payload"]["cashflow_quote"])
            labels[pp["evidence_kind"]+":"+("WIN" if net>0 else "LOSS" if net<0 else "BREAKEVEN")]+=1
            closed.add(pid)
        elif k=="GAP":
            fields(p,"gap_start_ms gap_end_ms")
            gs,ge=ms(p["gap_start_ms"]),ms(p["gap_end_ms"])
            need(gs<ge<=t,"GAP_TIME")
            gaps+=1
        counts[k]+=1;previous=e["sha256"];commit=c;refs[previous]=e
    need(previous==checkpoint["tip_sha256"],"CHECKPOINT_TIP")
    expected=(plan["end_ms"]-plan["start_ms"])//HOUR*len(ASSETS)
    complete=len(slots)==expected and len(markouts)==expected and gaps==0
    return {"schema":VERSION,"plan_sha256":ph,"event_count":len(events),
        "tip_sha256":previous,"event_counts":dict(counts),"expected_slots":expected,
        "decision_slots":len(slots),"markout_slots":len(markouts),"gap_events":gaps,
        "structural_coverage":"COMPLETE_UNATTESTED" if complete else "INCOMPLETE",
        "accounting_label_counts_unattested":dict(labels),
        "positions_without_complete_close":len(positions)-len(closed),
        "checkpoint_authenticity":"EXTERNAL_INDEPENDENT_ATTESTATION_REQUIRED",
        "real_data_verdict":"DATA_NOT_QUALIFIED","adaptive_learning_eligible_rows":0,
        "production_authorized":False,"execution_authority":"NONE"}
