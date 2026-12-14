#!/usr/bin/env python3
"""Explicit local read-only input, hash-bound stages; stdout aggregate reports only."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import stat
from core import (VERSION, Unqualified, require, plan_info, ingest, select_rules,
                  evaluate_holdout, sha, hash_value)
from accounting import reconcile

MAX_BYTES = 128*1024*1024


def no_duplicates(pairs):
    d = {}
    for k,v in pairs:
        require(k not in d, "DUPLICATE_JSON_KEY")
        d[k] = v
    return d


def reject_constant(_):
    raise Unqualified("NONFINITE_JSON")


def read(path, expected):
    hash_value(expected)
    fd = os.open(path, os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
    try:
        a = os.fstat(fd)
        require(stat.S_ISREG(a.st_mode) and a.st_size <= MAX_BYTES, "INPUT_FILE_INVALID")
        with os.fdopen(os.dup(fd),"rb") as f:
            raw = f.read(MAX_BYTES+1)
        b = os.fstat(fd)
        require(len(raw)==a.st_size and (a.st_dev,a.st_ino,a.st_size,a.st_mtime_ns,a.st_ctime_ns)==
                (b.st_dev,b.st_ino,b.st_size,b.st_mtime_ns,b.st_ctime_ns), "INPUT_CHANGED")
        require(hashlib.sha256(raw).hexdigest()==expected,"INPUT_HASH_MISMATCH")
        return json.loads(raw,object_pairs_hook=no_duplicates,parse_constant=reject_constant)
    finally:
        os.close(fd)


def training_stage(plan, training, plan_hash, training_hash):
    start,end,_,_ = plan_info(plan)
    rules = select_rules(ingest(training,plan,start,end))
    return {"schema":VERSION,"plan_sha256":plan_hash,"training_sha256":training_hash,
            "rules":rules,"execution_authority":"NONE"}


def holdout_stage(plan, training, policy, holdout, plan_hash, training_hash):
    # Recompute training-selected rules; reject fabricated or changed policy.
    require(policy == training_stage(plan,training,plan_hash,training_hash),
            "FROZEN_POLICY_MISMATCH")
    _,_,start,end=plan_info(plan)
    report=evaluate_holdout(ingest(holdout,plan,start,end),policy["rules"])
    return {"schema":VERSION,"policy_content_sha256":sha(policy),"report":report,
            "provenance":"INDEPENDENT_SOURCE_AND_FREEZE_REVIEW_REQUIRED",
            "production_authorized":False}


def main(argv=None):
    p=argparse.ArgumentParser()
    sub=p.add_subparsers(dest="stage",required=True)
    a=sub.add_parser("accounting")
    a.add_argument("--id-field",required=True,choices=("trade_id","trade_key","id"))
    for key in ("ledger","accounting"):
        a.add_argument("--"+key,required=True)
        a.add_argument("--"+key+"-sha256",required=True)
    for stage in ("train","holdout"):
        a=sub.add_parser(stage)
        for key in (("plan","training") if stage=="train" else ("plan","training","policy","holdout")):
            a.add_argument("--"+key,required=True)
            a.add_argument("--"+key+"-sha256",required=True)
    args=p.parse_args(argv)
    def get(key):
        return read(getattr(args,key),getattr(args,key+"_sha256"))
    try:
        if args.stage=="accounting":
            report=reconcile(get("ledger"),get("accounting"),canonical_id_field=args.id_field)
        else:
            plan,train=get("plan"),get("training")
            if args.stage=="train":
                report=training_stage(plan,train,args.plan_sha256,args.training_sha256)
            else:
                report=holdout_stage(plan,train,get("policy"),get("holdout"),
                                     args.plan_sha256,args.training_sha256)
        print(json.dumps(report,sort_keys=True,indent=2,allow_nan=False))
        return 0
    except (Unqualified,OSError,ValueError,TypeError,KeyError,ArithmeticError) as exc:
        # Only our constant codes, never raw input, paths, credentials or tracebacks.
        print(json.dumps({"status":"DATA_NOT_QUALIFIED",
                          "reason":exc.args[0] if type(exc) is Unqualified else "INPUT_INVALID",
                          "execution_authority":"NONE"}))
        return 2


if __name__=="__main__":
    raise SystemExit(main())
