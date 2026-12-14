"""Fail-closed prospective campaign readiness checklist.

This module checks declared evidence receipts and exact plan bindings. It
does not authenticate external operators, approve a campaign, access data,
start collectors, freeze a plan, or grant execution authority.
"""
import re
import core
import decision_outcome_provenance as p

VERSION="GENESIS_CAMPAIGN_READINESS_V1"
GATES=(
    "INDEPENDENT_STACK_REVIEW","SOURCE_AND_CONFIG_FREEZE",
    "ALL_DECISION_PRODUCER_BINDING","QUALIFIED_CLOCK_AND_RECEIPTS",
    "INDEPENDENT_CHECKPOINT_CUSTODY","WRITER_FENCING",
    "ALL_ASSET_PILOT_COVERAGE","RESOURCE_AND_RECOVERY",
    "QUOTE_CANDLE_COST_CONTRACT","HISTORICAL_QUARANTINE",
    "OPERATOR_RESEARCH_APPROVAL",
)
PILOT_SLOTS=360
GIT_SHA1=re.compile(r"[0-9a-f]{40}")

def git_revision(value):
    p.need(type(value) is str and GIT_SHA1.fullmatch(value) is not None,"GIT_REVISION_INVALID")
    return value

def evaluate(plan,plan_sha,now,receipts,expected_head,pilot):
    """Legacy aggregate claims check only. Use pilot_evidence.evaluate_exact for manifest verification.

    This cannot establish actual coverage or authorize a campaign.
    """
    git_revision(expected_head);p.pin(plan_sha)
    p.need(core.sha(plan)==plan_sha,"READINESS_PLAN_PIN")
    start,end,hstart,hend=core.plan_info(plan)
    current=core.timestamp(now)
    p.need(type(receipts) is dict and set(receipts)<=set(GATES),"READINESS_GATE_SCHEMA")
    p.need(type(pilot) is dict and set(pilot)=={"slots","assets","qualified_rows","missing_rows","duplicate_rows","gap_rows","baseline_none_recorded","manifest_sha256","end_at"},"PILOT_SCHEMA")
    for k in ("slots","qualified_rows","missing_rows","duplicate_rows","gap_rows"):
        p.need(type(pilot[k]) is int and pilot[k]>=0,"PILOT_COUNT")
    p.need(type(pilot["baseline_none_recorded"]) is bool,"PILOT_NONE_FLAG")
    p.pin(pilot["manifest_sha256"])
    pend=core.timestamp(pilot["end_at"])
    coverage=(pilot["slots"]==PILOT_SLOTS and pilot["qualified_rows"]==PILOT_SLOTS and
              pilot["assets"]==list(core.ASSETS) and
              pilot["missing_rows"]==pilot["duplicate_rows"]==pilot["gap_rows"]==0 and
              pilot["baseline_none_recorded"] and pend<=current)
    missing=[];invalid=[]
    for gate in GATES:
        r=receipts.get(gate)
        if r is None:missing.append(gate);continue
        p.fields(r,"gate verdict research_head plan_sha256 evidence_sha256 reviewed_at")
        p.pin(r["evidence_sha256"])
        git_revision(r["research_head"])
        reviewed=core.timestamp(r["reviewed_at"])
        if not (r["gate"]==gate and r["verdict"]=="PASS" and
                r["research_head"]==expected_head and r["plan_sha256"]==plan_sha and
                reviewed<=current and reviewed<start):
            invalid.append(gate)
        if gate=="ALL_ASSET_PILOT_COVERAGE" and (
            r["evidence_sha256"]!=pilot["manifest_sha256"] or reviewed<pend):
            if gate not in invalid:invalid.append(gate)
    frozen=core.timestamp(plan["frozen_at"])
    time_ok=pend<=frozen<=current<start
    candidate=not missing and not invalid and coverage and time_ok
    return {"schema":VERSION,"missing_gates":missing,"invalid_gates":invalid,
            "pilot_declared_complete":coverage,"pilot_manifest_verified":False,"prospective_time_order":time_ok,
            "training_rows_required":(end-start).days*24*len(core.ASSETS),
            "holdout_rows_required":(hend-hstart).days*24*len(core.ASSETS),
            "structural_preflight":"PASS_CLAIMS_ONLY" if candidate else "HOLD",
            "independent_receipt_authentication_required":True,
            "campaign_ready":False,"campaign_activated":False,
            "adaptive_learning_eligible_rows":0,"execution_authority":"NONE",
            "production_authorized":False,
            "real_data_verdict":"DATA_NOT_QUALIFIED"}
