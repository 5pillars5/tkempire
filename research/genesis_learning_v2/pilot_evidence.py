"""Prospective 24-hour pilot manifest verifier. Offline and research-only.

Inputs are independently pinned canonical JSON bytes, NOT self-authenticating
claims. Replay the existing decision-to-outcome protocol, reconstruct all
360 normalized rows from their exact evidence references, then check the
unchanged learning input contract. External source/time/custody/first-quote
qualification and actual operator approval remain mandatory.
"""
from datetime import datetime, timezone, timedelta
from collections import Counter
import core
import decision_outcome_provenance as p
import prospective_evidence as q
import campaign_readiness as readiness

VERSION="GENESIS_PILOT_EVIDENCE_V1"
MAX_CONTRACT_BYTES=32768
MAX_MANIFEST_BYTES=2*1024*1024
MAX_EVENTS_BYTES=16*1024*1024
MAX_EVENTS=12000  # normalized pilot evidence only, NOT raw stream limits
SLOTS=360
KINDS=("CANDLE","QUOTE","DECISION","MARKOUT","GAP")

def need(ok,code):
    p.need(ok,code)

def decode(raw,cap,expected_sha):
    need(type(raw) is bytes and 0<len(raw)<=cap,"PILOT_BYTE_LIMIT")
    need(q.sha(raw)==p.pin(expected_sha),"PILOT_EXTERNAL_PIN")
    obj=q.strict_json(raw,cap)
    need(q.wire(obj)==raw,"PILOT_CANONICAL")
    return obj

def at(ms):
    return (datetime(1970,1,1,tzinfo=timezone.utc)+timedelta(milliseconds=p.ms(ms))).isoformat(timespec="milliseconds")

def contract_check(contract,expected_head):
    readiness.git_revision(expected_head)
    p.fields(contract,"schema research_head baseline_sources provenance_plan quote_policy_sha256 cost_contract_sha256")
    need(contract["schema"]==VERSION and readiness.git_revision(contract["research_head"])==expected_head,"PILOT_REVISION")
    need(contract["baseline_sources"]==core.PINNED_BASELINE,"PILOT_BASELINE_PINS")
    for k in ("quote_policy_sha256","cost_contract_sha256"):
        need(p.pin(contract[k])!=p.ZERO,"PILOT_CONTRACT_PIN")
    plan=contract["provenance_plan"]
    p.plan_check(plan)
    need(plan["end_ms"]-plan["start_ms"]==p.DAY,"PILOT_24H_WINDOW")
    # Freeze the pilot's own source/market/config contract before observation.
    # The later learning campaign's freeze is distinct and follows the pilot.
    return plan

def normalized(decision,markout,refs):
    d=decision["payload"];m=markout["payload"]
    def quote(ref):
        e=refs[ref]
        return {"at":at(e["event_ms"]),"known_at":at(e["committed_ms"]),
                "bid":e["payload"]["bid"],"ask":e["payload"]["ask"]}
    candles=[]
    for ref in d["candle_refs"]:
        e=refs[ref]
        candles.append({"end":at(e["event_ms"]),"known_at":at(e["committed_ms"]),
                        "close":e["payload"]["close"]})
    return {"asset":decision["asset"],"decision_at":at(d["slot_ms"]),
            "baseline_known_at":at(d["baseline_known_ms"]),
            "baseline_action":d["baseline_action"],
            "baseline_config_sha256":d["baseline_config_sha256"],
            "candles":candles,"entry":quote(m["entry_quote_ref"]),
            "exit":quote(m["exit_quote_ref"]),"carry_buy_bps":m["carry_buy_bps"],
            "carry_sell_bps":m["carry_sell_bps"],
            "carry_known_at":at(max(m["carry_known_ms"],markout["committed_ms"]))}

def reconstruct(plan,events,checkpoint):
    need(type(events) is list and 0<len(events)<=MAX_EVENTS,"PILOT_EVENT_LIMIT")
    for e in events:
        need(type(e) is dict and e.get("kind") in KINDS,"PILOT_NONRESEARCH_EVENT")
        need(p.ms(e.get("committed_ms"))<plan["end_ms"],"PILOT_LATE_COMMIT")
    replay=p.replay(plan,events,checkpoint)
    need(replay["structural_coverage"]=="COMPLETE_UNATTESTED" and
         replay["decision_slots"]==replay["markout_slots"]==SLOTS and replay["gap_events"]==0,
         "PILOT_INCOMPLETE_REPLAY")
    refs={e["sha256"]:e for e in events}
    decisions={e["sha256"]:e for e in events if e["kind"]=="DECISION"}
    markouts=[e for e in events if e["kind"]=="MARKOUT"]
    result=[]
    for m in markouts:
        d=decisions[m["payload"]["decision_ref"]]
        result.append({"decision_ref":d["sha256"],"markout_ref":m["sha256"],
                       "row":normalized(d,m,refs)})
    result.sort(key=lambda x:(core.timestamp(x["row"]["decision_at"]),x["row"]["asset"]))
    need(len(result)==SLOTS,"PILOT_ROW_COUNT")
    start=core.timestamp(at(plan["start_ms"]));end=core.timestamp(at(plan["end_ms"]))
    # Core enforces exact asset/hour grid, config pin, closed candles, quote
    # windows, explicit carry, and all outcomes known before the pilot ends.
    core.ingest([e["row"] for e in result],plan,start,end)
    return result,replay

def verify(contract_raw,contract_sha,manifest_raw,manifest_sha,events_raw,expected_head):
    plan_contract=decode(contract_raw,MAX_CONTRACT_BYTES,contract_sha)
    plan=contract_check(plan_contract,expected_head)
    manifest=decode(manifest_raw,MAX_MANIFEST_BYTES,manifest_sha)
    p.fields(manifest,"schema contract_sha256 events_sha256 checkpoint rows")
    need(manifest["schema"]==VERSION and manifest["contract_sha256"]==contract_sha,"PILOT_MANIFEST_CONTRACT")
    events=decode(events_raw,MAX_EVENTS_BYTES,manifest["events_sha256"])
    rows=manifest["rows"]
    need(type(rows) is list and len(rows)==SLOTS,"PILOT_ROW_COUNT")
    for row in rows:
        p.fields(row,"decision_ref markout_ref row")
        p.pin(row["decision_ref"]);p.pin(row["markout_ref"])
    expected,replay=reconstruct(plan,events,manifest["checkpoint"])
    # No reordered, missing, duplicate, substituted or altered rows.
    # Canonical comparison includes every normalized input and reference.
    need(q.wire(rows)==q.wire(expected),"PILOT_MANIFEST_ROW_MISMATCH")
    actions=Counter(x["row"]["baseline_action"] for x in expected)
    return {"schema":VERSION,"research_head":expected_head,
            "contract_sha256":contract_sha,"manifest_sha256":manifest_sha,
            "events_sha256":manifest["events_sha256"],"checkpoint":manifest["checkpoint"],
            "start_at":at(plan["start_ms"]),"end_at":at(plan["end_ms"]),
            "baseline_config_sha256":plan["baseline_config_sha256"],
            "quote_policy_sha256":plan_contract["quote_policy_sha256"],
            "cost_contract_sha256":plan_contract["cost_contract_sha256"],
            "structural_rows":SLOTS,"event_count":replay["event_count"],
            "baseline_actions":{k:actions[k] for k in core.ACTIONS},
            "pilot_manifest_verified":True,"structural_coverage":"COMPLETE_UNATTESTED",
            "external_authentication_required":True,
            "raw_quote_window_and_liquidity_review_required":True,
            "campaign_ready":False,"campaign_activated":False,
            "adaptive_learning_eligible_rows":0,"execution_authority":"NONE",
            "production_authorized":False,"real_data_verdict":"DATA_NOT_QUALIFIED"}

def evaluate_exact(plan,plan_sha,now,receipts,expected_head,
                   contract_raw,contract_sha,manifest_raw,manifest_sha,events_raw):
    """Only this entrypoint performs actual manifest/prefix verification.

    The legacy aggregate check remains for inherited compatibility tests.
    Never return real-data readiness based on either structural path.
    """
    evidence=verify(contract_raw,contract_sha,manifest_raw,manifest_sha,events_raw,expected_head)
    need(evidence["baseline_config_sha256"]==plan.get("baseline_config_sha256"),"PILOT_CAMPAIGN_CONFIG_MISMATCH")
    summary={"slots":SLOTS,"assets":list(core.ASSETS),"qualified_rows":SLOTS,
        "missing_rows":0,"duplicate_rows":0,"gap_rows":0,
        "baseline_none_recorded":True, # explicit action per row, even if NONE count is zero
        "manifest_sha256":manifest_sha,"end_at":evidence["end_at"]}
    report=readiness.evaluate(plan,plan_sha,now,receipts,expected_head,summary)
    report.update({"pilot_manifest_verified":True,"pilot_structural_rows":SLOTS,
                   "pilot_baseline_actions":evidence["baseline_actions"],
                   "pilot_contract_sha256":contract_sha,
                   "pilot_manifest_sha256":manifest_sha,
                   "pilot_prefix_tip_sha256":evidence["checkpoint"]["tip_sha256"],
                   "raw_quote_window_and_liquidity_review_required":True,
                   "independent_receipt_authentication_required":True})
    return report
