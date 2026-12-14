"""Deterministic storage preflight and measured synthetic capacity reporting.

Advisory/deny-only policy, not a running monitor or automatic deletion tool.
Free-space readings are not reservations; real deployments need filesystem
quotas, concurrent-write headroom and periodic independent archive audits.
"""
from dataclasses import dataclass
import os
from pathlib import Path
import math
import time

MIB=1024*1024
GIB=1024*MIB

def integer(x,minimum=0):
    if type(x) is not int or x<minimum:raise ValueError("capacity integer")
    return x

@dataclass(frozen=True)
class StoragePolicy:
    reserve_bytes:int=2*GIB
    warning_bytes:int=5*GIB
    maximum_archive_bytes:int=20*GIB
    maximum_parts:int=90000
    minimum_recovery_days:int=7
    def __post_init__(self):
        for v in (self.reserve_bytes,self.warning_bytes,self.maximum_archive_bytes,self.maximum_parts,self.minimum_recovery_days):integer(v,1)
        if self.warning_bytes<=self.reserve_bytes or self.maximum_parts>=100000:raise ValueError("unsafe storage policy")

def evaluate(*,policy,available,archive_bytes,parts,planned_bytes=0,planned_parts=0,daily_growth=0):
    if type(policy) is not StoragePolicy:raise ValueError("pinned policy required")
    for v in (available,archive_bytes,parts,planned_bytes,planned_parts,daily_growth):integer(v)
    remaining=available-planned_bytes
    total=archive_bytes+planned_bytes
    count=parts+planned_parts
    reasons=[]
    if remaining<policy.reserve_bytes:reasons.append("FREE_SPACE_RESERVE")
    if total>policy.maximum_archive_bytes:reasons.append("RETENTION_BUDGET")
    if count>policy.maximum_parts:reasons.append("EXPORT_PART_BUDGET")
    # Reserve must survive a configured recovery horizon at observed growth.
    safe=min(remaining-policy.reserve_bytes,policy.maximum_archive_bytes-total)
    days=None if daily_growth==0 else max(0,safe)/daily_growth
    if days is not None and days<policy.minimum_recovery_days:reasons.append("RECOVERY_HORIZON")
    warnings=[]
    if remaining<=policy.warning_bytes:warnings.append("LOW_FREE_SPACE")
    if total*5>=policy.maximum_archive_bytes*4:warnings.append("RETENTION_NEAR_LIMIT")
    if count*5>=policy.maximum_parts*4:warnings.append("PARTS_NEAR_LIMIT")
    return {"status":"HOLD" if reasons else "WARN" if warnings else "PASS",
            "reasons":reasons,"warnings":warnings,"remaining_bytes":remaining,
            "projected_archive_bytes":total,"projected_parts":count,"days_to_limit":days,
            "prune_authorized":False}

def measure_available(path):
    s=os.statvfs(path)
    return integer(s.f_bavail)*integer(s.f_frsize,1)

def measure_tree(path):
    """Measure actual allocated and logical file bytes; no symlink traversal."""
    p=Path(path)
    if not p.is_absolute() or p.resolve(strict=True)!=p or not p.is_dir():raise ValueError("canonical directory")
    files=logical=allocated=0
    for root,dirs,names in os.walk(p,followlinks=False):
        for name in dirs+names:
            q=Path(root)/name
            if q.is_symlink():raise ValueError("symlink in capacity scope")
        for name in names:
            q=Path(root)/name;s=q.stat()
            if not q.is_file() or s.st_nlink!=1:raise ValueError("nonregular capacity object")
            files+=1;logical+=s.st_size;allocated+=s.st_blocks*512
    return {"files":files,"logical_bytes":logical,"allocated_bytes":allocated}

def measured_growth(samples):
    """Observed endpoint slope, with no claim of a production forecast."""
    if not isinstance(samples,list) or len(samples)<2:raise ValueError("two samples required")
    prev=None
    for x in samples:
        if not isinstance(x,dict) or set(x)!={"sequence","logical_bytes","allocated_bytes","elapsed_s"}:raise ValueError("sample schema")
        integer(x["sequence"],1);integer(x["logical_bytes"]);integer(x["allocated_bytes"])
        if type(x["elapsed_s"]) not in (int,float) or not math.isfinite(x["elapsed_s"]) or x["elapsed_s"]<0:raise ValueError("sample elapsed")
        if prev and (x["sequence"]<=prev["sequence"] or x["elapsed_s"]<prev["elapsed_s"]):raise ValueError("sample ordering")
        prev=x
    first,last=samples[0],samples[-1];delta=last["sequence"]-first["sequence"]
    return {"records_delta":delta,"logical_bytes_per_record":(last["logical_bytes"]-first["logical_bytes"])/delta,
            "allocated_bytes_per_record":(last["allocated_bytes"]-first["allocated_bytes"])/delta}
