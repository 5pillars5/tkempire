"""Trusted clock and independent evidence attestation v1, offline research.

Verifies signed *claims* from externally provisioned authorities. No NTP/NTS
client, external signer, network, clock mutation, engine integration or VPS
writes. Trust roots, UTC traceability, independence, actual receipt clocks
and durable anti-replay state are operational prerequisites, not proved here.
"""
import hashlib
from pathlib import Path
import subprocess
import tempfile

import decision_outcome_provenance as p
import prospective_evidence as q
import public_market_adapters as a
import public_market_clock_diagnostics as diag

VERSION="GENESIS_TRUSTED_CLOCK_ATTESTATION_V1"
MAX_WITNESSES=4
MAX_RTT_MS=200
MAX_WITNESS_ERROR_MS=25
MAX_MEASUREMENT_AGE_MS=30000
MAX_BOUND_MS=100
MAX_DRIFT_PPM=100
MAX_CHECKPOINT_AGE_MS=60000
MAX_CHECKPOINT_EVENTS=250000
DER_PREFIX=bytes.fromhex("302a300506032b6570032100")
ZERO="0"*64

def need(ok,code):
    p.need(ok,code)

def integer(n,lo,hi):
    need(type(n) is int and lo<=n<=hi,"INTEGER_BOUND")
    return n

def ceildiv(n,d):
    return (n+d-1)//d

def canonical(obj):
    return q.wire(obj)

def signed_bytes(domain,claim):
    need(domain in ("CLOCK_WITNESS","EVIDENCE_CHECKPOINT"),"SIGNATURE_DOMAIN")
    msg=("GENESIS:"+VERSION+":"+domain+"\n").encode("ascii")+canonical(claim)
    need(len(msg)<=8192,"CLAIM_SIZE")
    return msg

def signature_verify(domain,claim,signature,key,key_pin):
    need(type(key) is bytes and len(key)==44 and key.startswith(DER_PREFIX)
         and q.sha(key)==p.pin(key_pin),"KEY_PIN")
    need(type(signature) is bytes and len(signature)==64,"SIGNATURE_LENGTH")
    msg=signed_bytes(domain,claim)
    with tempfile.TemporaryDirectory(prefix="genesis-clock-fixture-") as d:
        root=Path(d)
        pub=root/"key";data=root/"claim";sig=root/"signature"
        pub.write_bytes(key);data.write_bytes(msg);sig.write_bytes(signature)
        try:
            r=subprocess.run(["/usr/bin/openssl","pkeyutl","-verify","-pubin",
                "-keyform","DER","-inkey",str(pub),"-rawin","-in",str(data),
                "-sigfile",str(sig)],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,timeout=5,check=False,
                env={"PATH":"/usr/bin:/bin","LC_ALL":"C"})
        except (OSError,subprocess.TimeoutExpired):
            raise p.Unqualified("VERIFIER_UNAVAILABLE") from None
    need(r.returncode==0,"BAD_SIGNATURE")

def policy_check(policy,expected_sha):
    p.fields(policy,"schema campaign_id plan_sha256 evidence_policy_sha256 authorities")
    need(policy["schema"]==VERSION,"POLICY_VERSION")
    p.ident(policy["campaign_id"])
    p.pin(policy["plan_sha256"]);p.pin(policy["evidence_policy_sha256"])
    need(p.digest(policy)==p.pin(expected_sha),"POLICY_PIN")
    auth=policy["authorities"]
    need(type(auth) is dict and 3<=len(auth)<=MAX_WITNESSES+1,"AUTHORITY_COUNT")
    groups=set();keys=set();roles=[]
    for name,v in auth.items():
        p.ident(name)
        p.fields(v,"role independence_group public_key_sha256 valid_from_ms valid_until_ms")
        need(v["role"] in ("CLOCK","CHECKPOINT"),"AUTHORITY_ROLE")
        group=p.ident(v["independence_group"]);key=p.pin(v["public_key_sha256"])
        need(group not in groups and key not in keys,"AUTHORITY_NOT_DISTINCT")
        groups.add(group);keys.add(key);roles.append(v["role"])
        need(p.ms(v["valid_from_ms"])<p.ms(v["valid_until_ms"]),"AUTHORITY_VALIDITY")
    need(2<=roles.count("CLOCK")<=MAX_WITNESSES and roles.count("CHECKPOINT")==1,"AUTHORITY_QUORUM")
    return auth

def authority(auth,name,role,t):
    need(type(name) is str and name in auth,"UNKNOWN_AUTHORITY")
    a0=auth[name]
    need(a0["role"]==role and a0["valid_from_ms"]<=t<a0["valid_until_ms"],"AUTHORITY_ROLE_OR_EXPIRY")
    return a0

def initial_state(policy_sha,campaign_id):
    return {"schema":VERSION,"policy_sha256":p.pin(policy_sha),"campaign_id":p.ident(campaign_id),
            "sequence":0,"checkpoint_tip_sha256":ZERO,"event_count":0,
            "last_claim_sha256":ZERO,"last_challenge":ZERO}

def state_check(state,state_sha,policy,policy_sha):
    p.fields(state,"schema policy_sha256 campaign_id sequence checkpoint_tip_sha256 event_count last_claim_sha256 last_challenge")
    need(p.digest(state)==p.pin(state_sha),"EXTERNAL_STATE_PIN")
    need(state["schema"]==VERSION and state["policy_sha256"]==policy_sha and
         state["campaign_id"]==policy["campaign_id"],"STATE_SCOPE")
    integer(state["sequence"],0,2**53-2)
    integer(state["event_count"],0,MAX_CHECKPOINT_EVENTS)
    for k in ("checkpoint_tip_sha256","last_claim_sha256","last_challenge"):p.pin(state[k])
    if state["sequence"]==0:
        need(state==initial_state(policy_sha,policy["campaign_id"]),"INITIAL_STATE")
    else:
        need(state["event_count"]>0 and all(state[k]!=ZERO for k in
            ("checkpoint_tip_sha256","last_claim_sha256","last_challenge")),"STATE_NONINITIAL")

def request_check(req,policy,policy_sha,state,state_sha):
    p.fields(req,"schema policy_sha256 campaign_id sequence previous_state_sha256 challenge epoch")
    need(req["schema"]==VERSION and req["policy_sha256"]==policy_sha and
         req["campaign_id"]==policy["campaign_id"],"REQUEST_SCOPE")
    need(integer(req["sequence"],1,2**53-1)==state["sequence"]+1
         and req["previous_state_sha256"]==state_sha,"REPLAY_OR_STATE_SEQUENCE")
    need(p.pin(req["challenge"]) not in (ZERO,state["last_challenge"]),"CHALLENGE_REUSE")
    p.ident(req["epoch"])

def local_clock(c,epoch):
    q.check_clock(c)
    need(c["epoch"]==epoch,"CLOCK_EPOCH")

def ordered(c,d,epoch,max_elapsed_ms):
    local_clock(c,epoch);local_clock(d,epoch)
    wall=d["wall_ms"]-c["wall_ms"]
    mono=d["mono_ns"]-c["mono_ns"]
    need(0<=wall<=max_elapsed_ms and 0<=mono<=max_elapsed_ms*1000000,"CLOCK_ORDER_OR_AGE")
    # 2 ms covers wall-clock integer truncation at both samples.
    drift=ceildiv(mono*MAX_DRIFT_PPM,10**12)
    residual=ceildiv(abs(wall*1000000-mono),1000000)
    need(residual<=2+drift,"CLOCK_STEP_OR_DRIFT")
    return drift+residual+2

def clock_report(policy,policy_sha,state,state_sha,request,samples,target):
    """Conservative bound for one receipt, conditional on signed witness truth.

    Each witness signs UTC time sampled between a challenge send and receipt.
    Propagate its complete offset interval to target using bounded drift and
    wall/monotonic residual. Require overlapping intervals, then take their
    UNION envelope, not optimistic intersection or RTT/2 symmetry.
    """
    auth=policy_check(policy,policy_sha)
    state_check(state,state_sha,policy,policy_sha)
    request_check(request,policy,policy_sha,state,state_sha)
    epoch=request["epoch"];local_clock(target,epoch)
    required={n for n,v in auth.items() if v["role"]=="CLOCK"}
    need(type(samples) is list and len(samples)==len(required),"WITNESS_QUORUM")
    seen=set();bounds=[]
    for s in samples:
        p.fields(s,"claim signature public_der sent received")
        c=s["claim"]
        p.fields(c,"schema authority_id request_sha256 send_clock_sha256 utc_sample_ms uncertainty_ms")
        need(c["schema"]==VERSION and c["request_sha256"]==p.digest(request),"WITNESS_REQUEST")
        name=c["authority_id"]
        need(type(name) is str and name in required and name not in seen,"WITNESS_DUPLICATE_OR_UNKNOWN")
        seen.add(name)
        sent,received=s["sent"],s["received"]
        slack=ordered(sent,received,epoch,MAX_RTT_MS)
        propagation=ordered(received,target,epoch,MAX_MEASUREMENT_AGE_MS)
        need(c["send_clock_sha256"]==p.digest(sent),"WITNESS_SEND_BINDING")
        utc=p.ms(c["utc_sample_ms"])
        uncertainty=integer(c["uncertainty_ms"],1,MAX_WITNESS_ERROR_MS)
        # Validity covers the full signed witness UTC interval.
        root=authority(auth,name,"CLOCK",utc)
        need(root["valid_from_ms"]<=utc-uncertainty and utc+uncertainty<root["valid_until_ms"],"WITNESS_KEY_WINDOW")
        signature_verify("CLOCK_WITNESS",c,s["signature"],s["public_der"],root["public_key_sha256"])
        pad=slack+propagation
        lower=utc-uncertainty-received["wall_ms"]-pad
        upper=utc+uncertainty-sent["wall_ms"]+pad
        bounds.append({"authority_id":name,"claim_sha256":p.digest(c),
            "receipt_sha256":p.digest(received),"lower_ms":lower,"upper_ms":upper,
            "round_trip_ms_ceiling":ceildiv(received["mono_ns"]-sent["mono_ns"],1000000)})
    need(seen==required,"WITNESS_QUORUM")
    need(max(b["lower_ms"] for b in bounds)<=min(b["upper_ms"] for b in bounds),"WITNESS_DISAGREEMENT")
    lower=min(b["lower_ms"] for b in bounds);upper=max(b["upper_ms"] for b in bounds)
    bound=max(abs(lower),abs(upper))
    need(bound<=MAX_BOUND_MS,"CLOCK_BOUND_EXCEEDED")
    return {"schema":VERSION,"request_sha256":p.digest(request),
        "policy_sha256":policy_sha,"receipt_sha256":p.digest(target),
        "epoch":epoch,"offset_lower_ms":lower,"offset_upper_ms":upper,
        "conditional_uncertainty_ms":bound,
        "witnesses":sorted(bounds,key=lambda b:b["authority_id"]),
        "status":"SIGNED_BOUND_CONDITIONAL_ON_EXTERNAL_TRUST",
        "independence_proven":False,"trusted_clock_verified":False,
        "applied_clock_correction_ms":0}

def receipt_provenance(raw_sha,venue,instrument,source_event_ms,target,report):
    """Bind original timestamp to receipt; do not replace exchange time.

    Keep the original 100 ms assumed bound and 2000 ms age gate. The new
    conditional bound is diagnostic only; no narrow-bound promotion.
    """
    p.pin(raw_sha);p.ident(instrument)
    need(venue in ("HYPERLIQUID_PERP","BINANCE_US_SPOT"),"VENUE")
    need(report["receipt_sha256"]==p.digest(target) and report["epoch"]==target["epoch"],"RECEIPT_REPORT_BINDING")
    need(type(report["conditional_uncertainty_ms"]) is int and 0<=report["conditional_uncertainty_ms"]<=MAX_BOUND_MS,"REPORT_BOUND")
    c=a.receipt(target["wall_ms"],target["mono_ns"],target["epoch"],100)
    d=diag.ClockDiagnostics();classification=d.observe(source_event_ms,c)
    return {"raw_sha256":raw_sha,"venue":venue,"instrument":instrument,
        "original_exchange_event_ms":source_event_ms,"receipt":target.copy(),
        "clock_report_sha256":p.digest(report),"legacy_clock_classification":classification,
        "applied_clock_correction_ms":0,"exchange_clock_authenticated":False,
        "adaptive_learning_eligible":False}

def transition(policy,policy_sha,state,state_sha,request,samples,target,
               claim,signature,public_der,expected,verification_clock):
    """Pure anti-replay transition. Caller must persist next state atomically.

    Reusing a stale external state pin defeats freshness: no durable state
    store or trusted writer is supplied. A checkpoint claim is not full replay.
    """
    report=clock_report(policy,policy_sha,state,state_sha,request,samples,target)
    auth=policy_check(policy,policy_sha)
    p.fields(expected,"event_count tip_sha256 source_manifest_sha256")
    integer(expected["event_count"],state["event_count"]+1,MAX_CHECKPOINT_EVENTS)
    for k in ("tip_sha256","source_manifest_sha256"):p.pin(expected[k])
    need(expected["tip_sha256"] not in (ZERO,state["checkpoint_tip_sha256"]),"CHECKPOINT_TIP_REUSE")
    p.fields(claim,"schema authority_id request_sha256 plan_sha256 evidence_policy_sha256 previous_checkpoint_tip_sha256 previous_event_count event_count tip_sha256 source_manifest_sha256 clock_report_sha256 issued_ms")
    need(claim["schema"]==VERSION and claim["request_sha256"]==p.digest(request)
         and claim["plan_sha256"]==policy["plan_sha256"]
         and claim["evidence_policy_sha256"]==policy["evidence_policy_sha256"],"CHECKPOINT_SCOPE")
    need(claim["previous_checkpoint_tip_sha256"]==state["checkpoint_tip_sha256"]
         and integer(claim["previous_event_count"],0,MAX_CHECKPOINT_EVENTS)==state["event_count"],"CHECKPOINT_PREDECESSOR")
    need(integer(claim["event_count"],1,MAX_CHECKPOINT_EVENTS)==expected["event_count"]
         and claim["tip_sha256"]==expected["tip_sha256"]
         and claim["source_manifest_sha256"]==expected["source_manifest_sha256"]
         and claim["clock_report_sha256"]==p.digest(report),"CHECKPOINT_EXPECTATION")
    issued=p.ms(claim["issued_ms"])
    # The signer sees the target report before signing. Validate issuance
    # AFTER the target receipt and BEFORE a distinct verification receipt.
    # Propagate the bound rather than accepting a caller-supplied UTC time.
    pad=ordered(target,verification_clock,request["epoch"],MAX_CHECKPOINT_AGE_MS)
    need(report["conditional_uncertainty_ms"]+pad<=MAX_BOUND_MS,"VERIFICATION_CLOCK_BOUND")
    target_hi=target["wall_ms"]+report["offset_upper_ms"]
    utc_lo=verification_clock["wall_ms"]+report["offset_lower_ms"]-pad
    utc_hi=verification_clock["wall_ms"]+report["offset_upper_ms"]+pad
    need(target_hi<=issued<=utc_lo and utc_hi-issued<=MAX_CHECKPOINT_AGE_MS,"CHECKPOINT_TIME")
    root=authority(auth,claim["authority_id"],"CHECKPOINT",issued)
    need(utc_hi<root["valid_until_ms"],"CHECKPOINT_KEY_EXPIRED_AT_RECEIPT")
    signature_verify("EVIDENCE_CHECKPOINT",claim,signature,public_der,root["public_key_sha256"])
    next_state={**state,"sequence":request["sequence"],"event_count":expected["event_count"],
        "checkpoint_tip_sha256":expected["tip_sha256"],"last_claim_sha256":p.digest(claim),
        "last_challenge":request["challenge"]}
    return {"signature_valid":True,"clock_report":report,
        "next_state":next_state,"next_state_sha256":p.digest(next_state),
        "verification_clock_sha256":p.digest(verification_clock),
        "durable_replay_state_required":True,"full_prefix_replay_required":True,
        "source_truth_verified":False,"trusted_clock_verified":False,
        "real_data_verdict":"DATA_NOT_QUALIFIED","adaptive_learning_eligible_rows":0,
        "execution_authority":"NONE","production_authorized":False}
