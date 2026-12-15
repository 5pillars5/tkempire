"""Read-only continuous Vault monitor fixture; no scheduler installation.

Probe returns already authenticated floor usage and a native/floor agreement
assertion. Only fixed reason codes are delivered. Never restarts any service,
deletes evidence, invokes a trader, or changes credentials. A blocked probe
can delay this loop; independent supervisor/heartbeat delivery remains a
production gate.
"""
from dataclasses import dataclass
import math
import threading
import time
from phase7_capacity import StoragePolicy,evaluate,measure_tree,measure_available
from phase7_witness import inttime

METRICS=("requests","writes","reads","history_bytes")
@dataclass(frozen=True)
class Policy:
    storage:StoragePolicy=StoragePolicy()
    interval_s:float=60
    stale_s:float=150
    repeat_s:float=300
    warning_percent:int=60
    critical_percent:int=80
    def __post_init__(self):
        for x in (self.interval_s,self.stale_s,self.repeat_s):
            if type(x) not in (int,float) or not math.isfinite(x) or x<=0:raise ValueError("monitor duration")
        if self.stale_s<self.interval_s or self.repeat_s<self.interval_s or type(self.warning_percent) is not int or type(self.critical_percent) is not int or not 0<self.warning_percent<self.critical_percent<=100:
            raise ValueError("monitor policy")

def inspect(*,policy,root,probe,limits,daily_growth):
    try:
        size=measure_tree(root);available=measure_available(root)
        capacity=evaluate(policy=policy.storage,available=available,archive_bytes=size["allocated_bytes"],parts=size["files"],daily_growth=daily_growth)
    except Exception:
        return {"status":"HOLD","reasons":["STORAGE_PROBE_FAILED"],"warnings":[]}
    reasons=list(capacity["reasons"]);warnings=list(capacity["warnings"])
    days=capacity["days_to_limit"]
    if days is not None and days<14 and days>=policy.storage.minimum_recovery_days:warnings.append("RECOVERY_HORIZON_WARNING")
    try:
        result=probe()
        if not isinstance(result,dict) or set(result)!={"agreement","usage"} or result["agreement"] is not True:raise ValueError("authority agreement")
        usage=result["usage"]
        if not isinstance(usage,dict) or set(usage)!={"day",*METRICS}:raise ValueError("quota usage")
        for k in METRICS:
            n,limit=usage[k],limits[k]
            if type(n) is not int or type(limit) is not int or n<0 or limit<=0:raise ValueError("quota metric")
            if 100*n>=policy.critical_percent*limit:reasons.append("QUOTA_"+k.upper())
            elif 100*n>=policy.warning_percent*limit:warnings.append("QUOTA_"+k.upper())
    except Exception:reasons.append("AUTHORITY_UNAVAILABLE_OR_DISAGREES")
    return {"status":"HOLD" if reasons else "WARN" if warnings else "PASS","reasons":sorted(set(reasons)),"warnings":sorted(set(warnings))}

class Monitor:
    def __init__(self,*,policy,check,notify,clock=time.monotonic):
        if type(policy) is not Policy or not all(callable(x) for x in (check,notify,clock)):raise ValueError("monitor configuration")
        self.policy,self.check,self.notify,self.clock=policy,check,notify,clock
        self.last=None;self.sample_at=None;self.last_notice=None;self.last_notice_at=None
        self.delivery_failed=False;self.lock=threading.Lock()
    def tick(self):
        started=self.clock()
        try:
            r=self.check()
            if not isinstance(r,dict) or set(r)!={"status","reasons","warnings"} or r["status"] not in ("PASS","WARN","HOLD"):raise ValueError("monitor sample")
        except Exception:r={"status":"HOLD","reasons":["MONITOR_PROBE_FAILED"],"warnings":[]}
        now=self.clock()
        if now<started or now-started>self.policy.stale_s:r={"status":"HOLD","reasons":["MONITOR_PROBE_DEADLINE"],"warnings":[]}
        with self.lock:
            if self.sample_at is not None and now<self.sample_at:r={"status":"HOLD","reasons":["MONITOR_CLOCK_ROLLBACK"],"warnings":[]}
            self.last,self.sample_at=r,now
            sig=(r["status"],tuple(r["reasons"]),tuple(r["warnings"]))
            due=(self.last_notice!=sig or self.delivery_failed or (r["status"]!="PASS" and now-self.last_notice_at>=self.policy.repeat_s))
            if due:
                try:
                    if self.notify({"status":r["status"],"reasons":list(r["reasons"]),"warnings":list(r["warnings"])}) is not True:raise ValueError("alert not acknowledged")
                    self.last_notice,self.last_notice_at=sig,now;self.delivery_failed=False
                except Exception:self.delivery_failed=True
            return self.status_locked(now)
    def status_locked(self,now):
        if self.last is None or not 0<=now-self.sample_at<=self.policy.stale_s:return {"status":"HOLD","reasons":["MONITOR_STALE"],"warnings":[]}
        r={"status":self.last["status"],"reasons":list(self.last["reasons"]),"warnings":list(self.last["warnings"])}
        if self.delivery_failed:r["status"]="HOLD";r["reasons"].append("MONITOR_ALERT_UNACKNOWLEDGED")
        return r
    def status(self):
        with self.lock:return self.status_locked(self.clock())
    def run(self,stop,*,maximum_ticks):
        if type(maximum_ticks) is not int or not 1<=maximum_ticks<=10000:raise ValueError("bounded fixture ticks")
        for _ in range(maximum_ticks):
            if stop.is_set():break
            self.tick()
            if stop.wait(self.policy.interval_s):break
