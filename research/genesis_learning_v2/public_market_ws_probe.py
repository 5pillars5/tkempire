"""One-shot unauthenticated public WS qualification, CI only.

BTC/BTCUSDT, three streams, two independently opened sessions each.
No orders, private endpoints, credentials, production paths or persistent writes.
Application receipt times are not hardware/kernel receive timestamps.
"""
import asyncio
from collections import Counter
import hashlib
import json
import resource
import ssl
import time
import urllib.request

from websockets.asyncio.client import connect
import public_market_adapters as a
import prospective_evidence as q
import decision_outcome_provenance as p
import public_market_clock_diagnostics as clocks

HL="wss://api.hyperliquid.xyz/ws"
BUS="wss://stream.binance.us:9443/ws/"
REST="https://api.binance.us/api/v3/"
DURATIONS=(40,40)
MAX_BUFFER_FRAMES=256
MAX_BUFFER_BYTES=2*1024*1024
EPOCH="ci-public-probe"
TLS=ssl.create_default_context()

def now():
    # Explicit assumed bound for diagnostic checks, NOT NTP attestation.
    return a.receipt(time.time_ns()//1000000,time.monotonic_ns(),EPOCH,100)

def get(url,body=None):
    r=urllib.request.Request(url,data=q.wire(body) if body is not None else None,
         headers={"Content-Type":"application/json","Cache-Control":"no-cache",
                  "User-Agent":"GenesisPublicEvidenceProbe/1"})
    with urllib.request.urlopen(r,timeout=6,context=TLS) as resp:
        raw=resp.read(a.MAX_METADATA+1)
        p.need(len(raw)<=a.MAX_METADATA,"REST_CAP")
        return raw

def emit(obj):
    print(json.dumps(obj,sort_keys=True,allow_nan=False),flush=True)

def reason(e):
    if isinstance(e,p.Unqualified):
        s=str(e)
        if len(s)<=100 and all(c.isupper() or c.isdigit() or c=="_" for c in s):
            return s
    return type(e).__name__

class RunBudget:
    def __init__(self):
        self.frames=0;self.bytes=0;self.failed=False
        self.sec=None;self.n=0
        self.high_water=0;self.first_breach=None;self.bucket_streams=Counter()
    def charge(self,raw,session):
        sec=time.monotonic_ns()//1000000000
        if sec!=self.sec:
            self.sec=sec;self.n=0;self.bucket_streams.clear()
        self.frames+=1;self.bytes+=len(raw);self.n+=1
        self.bucket_streams[session]+=1
        self.high_water=max(self.high_water,self.n)
        reasons=[]
        if self.frames>a.MAX_FRAMES:reasons.append("TOTAL_FRAMES")
        if self.bytes>a.MAX_BYTES:reasons.append("TOTAL_BYTES")
        if self.n>a.MAX_PER_SECOND:reasons.append("FRAMES_PER_SECOND")
        if reasons:
            self.failed=True
            if self.first_breach is None:
                self.first_breach={"reasons":reasons,"session":session,
                    "frames":self.frames,"bytes":self.bytes,"bucket_frames":self.n,
                    "bucket_streams":dict(self.bucket_streams)}
        p.need(not self.failed,"RUN_BUDGET_LATCHED")

def keep_digest(tip,raw,c,session):
    # Digest of observed frames and app receipt, not an external attestation.
    return hashlib.sha256(bytes.fromhex(tip)+q.wire({
        "raw_sha256":q.sha(raw),"receipt":c,"session":session
    })).hexdigest()

async def receive(ws,deadline):
    remaining=deadline-time.monotonic()
    if remaining<=0:return None
    try:
        msg=await asyncio.wait_for(ws.recv(),timeout=min(1.0,remaining))
    except TimeoutError:
        return None
    c=now()
    p.need(type(msg) is str,"NON_TEXT_MESSAGE")
    raw=msg.encode("utf-8")
    p.need(0<len(raw)<=a.MAX_FRAME,"FRAME_CAP")
    return raw,c

async def observe(kind,binding,index,duration,run_budget):
    sid=f"{kind}-{index}"
    out={"stream":kind,"session_id":sid,"requested_seconds":duration,
         "frames":0,"bytes":0,"schema_frames":0,"two_sided":0,
         "clock_accepted":0,"clock_rejected":0,"duplicates":0,
         "control_frames":0,"depth_intervals":0,"depth_stale":0,
         "snapshot_bridge":False,"exchange_gap_free":False,
         "checkpoint_trust":"UNATTESTED","status":"HOLD","errors":{}}
    errors=Counter();tip=p.ZERO;opened=None;obs=None;depth=None
    clock_diag=clocks.ClockDiagnostics(); receipt_last=None
    snapshot_task=None;buf=[];bufbytes=0;first_ms=None;last_ms=None
    start=time.monotonic();cpu=time.process_time()
    def record(raw,c):
        nonlocal tip,first_ms,last_ms,receipt_last
        run_budget.charge(raw,sid);tip=keep_digest(tip,raw,c,sid)
        if receipt_last is not None:
            a.clock_order(receipt_last,c)
        receipt_last=c.copy()
        out["frames"]+=1;out["bytes"]+=len(raw)
        if first_ms is None:first_ms=c["mono_ns"]
        last_ms=c["mono_ns"]
    def apply_depth(raw,c):
        nonlocal depth
        d=q.strict_json(raw,a.MAX_FRAME)
        p.fields(d,"e E s U u b a")
        p.need(d["e"]=="depthUpdate" and d["s"]==binding["instrument"],"DEPTH_INSTRUMENT")
        # Validate the complete wire shape even before snapshot is available.
        p.need(a.integer(d["U"],1)<=a.integer(d["u"],1),"DEPTH_INTERVAL")
        p.ms(d["E"]);a.depth_levels(d["b"]);a.depth_levels(d["a"])
        out["schema_frames"]+=1
        clock_diag.observe(d["E"],c)
        if depth is not None:
            outcome=depth.apply(raw)
            out["depth_intervals"]+=int(outcome=="INTERVAL_ACCEPTED_NOT_BOOK_PROOF")
            out["depth_stale"]+=int(outcome=="STALE_OR_DUPLICATE_IGNORED")
            out["snapshot_bridge"]=depth.bridged
    async def attach_snapshot():
        nonlocal depth,buf
        raw=await snapshot_task
        depth=a.BinanceDepthSequence(binding,sid,raw,binding["instrument"])
        out["snapshot_sha256"]=depth.snapshot_hash
        out["snapshot_bytes"]=len(raw)
        out["snapshot_last_update_id"]=depth.last
        # The buffer is already wire-validated; do not count twice.
        for raw0,c0 in buf:
            outcome=depth.apply(raw0)
            out["depth_intervals"]+=int(outcome=="INTERVAL_ACCEPTED_NOT_BOOK_PROOF")
            out["depth_stale"]+=int(outcome=="STALE_OR_DUPLICATE_IGNORED")
        out["snapshot_bridge"]=depth.bridged
        buf=[]
    url=HL if kind=="HL_BBO" else BUS+("btcusdt@bookTicker" if kind=="BUS_BOOK_TICKER" else "btcusdt@depth@100ms")
    try:
        async with connect(url,ssl=TLS,proxy=None,compression=None,max_size=a.MAX_FRAME,
                           max_queue=8,open_timeout=7,close_timeout=2,ping_interval=None) as ws:
            opened=time.monotonic()
            deadline=opened+duration
            out["connected"]=True
            if kind=="HL_BBO":
                await ws.send(json.dumps({"method":"subscribe","subscription":{"type":"bbo","coin":"BTC"}}))
            if kind!="BUS_DEPTH":
                obs=a.ObservationSession(binding,kind,sid,now(),a.Budget())
            while time.monotonic()<deadline:
                if snapshot_task is not None and depth is None and snapshot_task.done():
                    await attach_snapshot()
                item=await receive(ws,deadline)
                if item is None:continue
                raw,c=item;record(raw,c)
                if kind=="HL_BBO":
                    d=q.strict_json(raw,a.MAX_FRAME)
                    if type(d) is dict and d.get("channel")=="subscriptionResponse":
                        out["control_frames"]+=1
                        continue
                if kind=="BUS_DEPTH":
                    apply_depth(raw,c)
                    if depth is None:
                        buf.append((raw,c));bufbytes+=len(raw)
                        p.need(len(buf)<=MAX_BUFFER_FRAMES and bufbytes<=MAX_BUFFER_BYTES,"DEPTH_BUFFER_CAP")
                        if snapshot_task is None:
                            # Start snapshot only AFTER at least one diff has
                            # been received and retained on this connection.
                            snapshot_task=asyncio.create_task(asyncio.to_thread(
                                get,REST+"depth?symbol=BTCUSDT&limit=1000"))
                    continue
                d=a.decode_quote(raw,binding,kind)
                out["schema_frames"]+=1;out["two_sided"]+=int(d["top"] is not None)
                clock_diag.observe(d["exchange_event_ms"],c)
                # Once a session rejects clock/sequence it remains closed.
                # Continue schema-only inspection; do not repair observations.
                if not obs.closed:
                    try:
                        r=obs.ingest(raw,c)
                        out["duplicates"]+=int(r["duplicate_bytes"])
                    except p.Unqualified as e:
                        errors[reason(e)]+=1
            if snapshot_task is not None and depth is None:
                await asyncio.wait_for(attach_snapshot(),timeout=7)
            out["full_window_observed"]=time.monotonic()>=deadline
            out["observation_seconds"]=round(time.monotonic()-opened,3)
            if kind=="BUS_DEPTH":
                out["last_update_id"]=depth.last if depth is not None else None
                out["status"]="PASS_INTERVALS_ONLY" if out["snapshot_bridge"] and out["depth_intervals"]>=2 else "HOLD"
            elif out["schema_frames"]>=2 and out["two_sided"]>=1:
                out["status"]="PASS_SCHEMA_ONLY"
            # Clock qualification is separate; no receipt-only feed can
            # establish venue event time. No gap-free claims.
            if out["status"]=="HOLD" and out["schema_frames"]<2:
                out["coverage_reason"]="INSUFFICIENT_MARKET_UPDATES"
    except Exception as e:
        errors[reason(e)]+=1
        out["status"]="HOLD"
    finally:
        if snapshot_task is not None and not snapshot_task.done():
            snapshot_task.cancel()
        if obs is not None:
            obs.end("SESSION_BOUNDARY")
            try:
                obs.ingest(b"{}",now())
            except p.Unqualified as e:
                out["old_session_rejected"]=str(e)=="SESSION_ENDED"
        if depth is not None:
            depth.end()
            try:
                depth.apply(b"{}")
            except p.Unqualified as e:
                out["old_session_rejected"]=str(e)=="DEPTH_RESYNC_REQUIRED"
        out.update(clock_diag.report())
        if errors:out["clock_status"]="HOLD"
        out["errors"]=dict(errors)
        out["local_frame_chain_tip"]=tip
        out["duration_seconds"]=round(time.monotonic()-start,3)
        # process CPU shared across concurrent tasks; do not sum per-stream.
        out["process_cpu_overlap_seconds"]=round(time.process_time()-cpu,3)
        out["frame_span_seconds"]=round((last_ms-first_ms)/1e9,3) if first_ms is not None else 0
        emit(out)
    return out

def sample_server_time(stage):
    samples=[]
    for i in range(3):
        try:
            before=now();raw=get(REST+"time");after=now()
            d=q.strict_json(raw,1024)
            p.fields(d,"serverTime")
            samples.append({"sample":i+1,"status":"OBSERVED_UNATTESTED",
                "response_sha256":q.sha(raw),**clocks.server_time_bracket(d["serverTime"],before,after)})
        except Exception as e:
            samples.append({"sample":i+1,"status":"HOLD","error":reason(e)})
    emit({"probe":"binance_us_server_time","stage":stage,"samples":samples,
          "trusted_clock_verified":False,"applied_clock_correction_ms":0})
    return samples

async def main():
    start=time.monotonic();cpu=time.process_time()
    budget=RunBudget()
    h,b=await asyncio.gather(asyncio.to_thread(get,"https://api.hyperliquid.xyz/info",{"type":"meta"}),
                             asyncio.to_thread(get,REST+"exchangeInfo"))
    hm=a.metadata(h,"HYPERLIQUID_PERP");bm=a.metadata(b,"BINANCE_US_SPOT")
    emit({"metadata":"PASS_SCHEMA_ONLY","hyperliquid_mapped":len(hm["bindings"]),
          "binance_us_mapped":len(bm["bindings"]),"hyperliquid_sha256":hm["metadata_sha256"],
          "binance_us_sha256":bm["metadata_sha256"]})
    jobs=[("HL_BBO",hm["bindings"]["BTC"]),("BUS_BOOK_TICKER",bm["bindings"]["BTC"]),
          ("BUS_DEPTH",bm["bindings"]["BTC"])]
    all_sessions=[]
    before=await asyncio.to_thread(sample_server_time,"before")
    for idx,dur in enumerate(DURATIONS,1):
        all_sessions.extend(await asyncio.gather(*(observe(k,v,idx,dur,budget) for k,v in jobs)))
    after=await asyncio.to_thread(sample_server_time,"after")
    results={}
    for kind,_ in jobs:
        s=[r for r in all_sessions if r["stream"]==kind]
        results[kind]={"sessions":len(s),"new_connection_schema_pass":all(r["status"].startswith("PASS") for r in s),
                       "old_session_rejected":all(r.get("old_session_rejected") is True for r in s),
                       "fresh_snapshot_bridge_each_session":all(r["snapshot_bridge"] for r in s) if kind=="BUS_DEPTH" else None,
                       "schema_frames":sum(r["schema_frames"] for r in s),
                       "clock_reason_counts":dict(sum((Counter(r["clock_reason_counts"]) for r in s),Counter())),
                       "clock_statuses":[r["clock_status"] for r in s]}
    emit({"probe":"public_ws_summary","streams":results,"frames":budget.frames,"bytes":budget.bytes,
          "budget_latched":budget.failed,"rate_high_water":budget.high_water,"first_budget_breach":budget.first_breach,"server_time_samples_ok":sum(x["status"]=="OBSERVED_UNATTESTED" for x in before+after),
          "applied_clock_correction_ms":0,"elapsed_seconds":round(time.monotonic()-start,3),
          "cpu_seconds":round(time.process_time()-cpu,3),"peak_rss_kib_linux":resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
          "full_order_book_reconstructed":False,"independent_checkpoint_trust":False,
          "trusted_clock_verified":False,"real_data_verdict":"DATA_NOT_QUALIFIED","execution_authority":"NONE"})

if __name__=="__main__":
    try:
        asyncio.run(asyncio.wait_for(main(),timeout=150))
    except Exception as e:
        emit({"probe":"public_ws_summary","status":"HOLD","error":reason(e),"real_data_verdict":"DATA_NOT_QUALIFIED","execution_authority":"NONE"})
