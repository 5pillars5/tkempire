"""Phase 6 pinned FDA offline fixture bridge. Never accepts live reports."""
import datetime as dt
from functools import lru_cache
import hashlib
import os
from pathlib import Path
import sys
import types
from private_spool import canonical,digest,timestamp,SOURCES,CATEGORIES,HOSTS

FDA_HEAD="384c61e1f4c824ffeab941115cdc0ad99727e76d"
BLOBS={"collector.py":"c36f2106b308101e464ec5957ad9dfa89cec69d3",
       "test_collector.py":"03b2c7072817462e4705e0f217b5f4fed5390a22"}
MAP={"OPENFDA":"FDA","CLINICALTRIALS":"CT","FDA_NEWS":"RSS","SEC_EDGAR":"SEC"}
COVERAGE={"FDA":("FDA",),"CT":("CT",),"RSS":("RSS",),"SEC":("SEC_MAP","SEC_0000001234")}
FAILURES=set(("FDA","CT","RSS","SEC_MAP","SEC_0000001234"))

@lru_cache(maxsize=1)
def modules():
    root=Path(os.environ["FDA_FIXTURE_ROOT"]).resolve(strict=True)
    loaded=[]
    for filename,expected in BLOBS.items():
        raw=(root/filename).read_bytes()
        # Git blob identity checked independently of the checkout ref.
        if hashlib.sha1(("blob "+str(len(raw))+"\0").encode()+raw).hexdigest()!=expected:
            raise ValueError("pinned FDA fixture blob mismatch")
        name=filename[:-3]
        if name in sys.modules:
            raise ValueError("FDA fixture module collision")
        m=types.ModuleType(name);m.__file__=str(root/filename)
        sys.modules[name]=m
        try:exec(compile(raw,m.__file__,"exec"),m.__dict__)
        except BaseException:
            del sys.modules[name];raise
        loaded.append(m)
    return tuple(loaded)

def utc_stamp(x):
    return dt.datetime.fromisoformat(x.replace("Z","+00:00")).astimezone(dt.timezone.utc).isoformat().replace("+00:00","Z")

def collect_fixture(now,failures=()):
    if now.tzinfo is None or now.utcoffset()!=dt.timedelta(0):
        raise ValueError("UTC required")
    if not isinstance(failures,(list,tuple)) or len(set(failures))!=len(failures) or set(failures)-FAILURES:
        raise ValueError("fixture failure class")
    c,t=modules()
    data={"api.fda.gov":t.app([t.sub()]),"clinicaltrials.gov":t.trial(),"www.fda.gov":t.RSS_SAMPLE,
          "www.sec.gov":{"0":{"title":"Example Biotech Inc.","cik_str":1234,"ticker":"EXMP"}},
          "data.sec.gov":t.sec()}
    for source,host in (("FDA","api.fda.gov"),("CT","clinicaltrials.gov"),("RSS","www.fda.gov"),
                        ("SEC_MAP","www.sec.gov"),("SEC_0000001234","data.sec.gov")):
        if source in failures:data[host]=OSError("fixture failure")
    client=t.Fake(data)
    report=c.collect(client,t.DAY,t.DAY,ciks=["0000001234"],now=lambda:now)
    if len(client.calls)!=5:
        raise ValueError("unexpected fixture request count")
    return report

def _normalize(report,failures):
    # This routine is private; callers use make_receipts() or verify_origin().
    if (report["schema"]!="GENESIS_FDA_CATALYST_RESEARCH_V1" or report["mode"]!="RESEARCH_ONLY"
            or report["publication"]!="DISABLED" or report["execution"]!="DISABLED" or report["small_cap_qualified"]!=0):
        raise ValueError("research-only report required")
    if any(digest(canonical(r["payload"]))!=r["payload_sha256"] for r in report["receipts"]):
        raise ValueError("original receipt hash mismatch")
    if set(report["coverage"])!={s for keys in COVERAGE.values() for s in keys}:
        raise ValueError("explicit source coverage required")
    out,bad={},{}
    for source in SOURCES:
        keys=COVERAGE[source]
        states=[report["coverage"][k]["status"] for k in keys]
        if any(s not in {"COMPLETE_QUERY","PARTIAL_QUERY"} for s in states):
            bad[source]="ERROR";continue
        raw=[r for r in report["receipts"] if r["source"] in keys]
        if len(raw)!=len(keys) or {r["source"] for r in raw}!=set(keys):
            raise ValueError("source receipt separation")
        stamp=utc_stamp(report["finished_at"])
        rows=[]
        for event in report["events"]:
            if MAP.get(event["source"])!=source:continue
            if event["category"]!=CATEGORIES[source] or event["research_only"] is not True or utc_stamp(event["observed_at"])!=stamp:
                raise ValueError("event provenance")
            # Explicitly minimal synthetic projection; do not forward titles,
            # sponsor identities, URLs, raw SEC map, receipt data or market claims.
            rows.append({"id":event["id"],"category":CATEGORIES[source],
                         "title":"SYNTHETIC "+CATEGORIES[source]+" "+event["source_date"],"observed_at":stamp})
        if len(rows)!=report["coverage"][keys[-1]]["rows"]:
            raise ValueError("fixture event count mismatch")
        rows.sort(key=lambda x:x["id"])
        out[source]={"mode":"SYNTHETIC_ONLY","source":source,"source_url":"https://"+HOSTS[source]+"/fixture",
                     "observed_at":stamp,"coverage":"PARTIAL_QUERY" if "PARTIAL_QUERY" in states else "COMPLETE_QUERY",
                     "payload":rows,"payload_sha256":digest(canonical(rows)),
                     "fixture_origin":{"commit":FDA_HEAD,"failures":sorted(failures),"report":report}}
    return out,bad

def make_run(now,failures=()):
    report=collect_fixture(now,failures)
    good,bad=_normalize(report,failures)
    return good,bad,{"commit":FDA_HEAD,"failures":sorted(failures),"report":report}

def make_receipts(now,failures=()):
    good,bad,_=make_run(now,failures)
    return good,bad

def verify_run(journal,generated):
    """Reproduce the entire signed run, even if every source failed."""
    if not isinstance(journal,dict) or set(journal)!={"commit","failures","report"} or journal["commit"]!=FDA_HEAD:
        raise ValueError("pinned run journal required")
    failures=journal["failures"]
    if (not isinstance(failures,list) or any(not isinstance(x,str) for x in failures)
            or failures!=sorted(set(failures)) or set(failures)-FAILURES):
        raise ValueError("run failure classes")
    report=journal["report"]
    if not isinstance(report,dict) or timestamp(utc_stamp(report["finished_at"]))!=generated:
        raise ValueError("journal generation time mismatch")
    reproduced=collect_fixture(generated,failures)
    if canonical(reproduced)!=canonical(report):
        raise ValueError("run journal replay mismatch")
    return _normalize(reproduced,failures)


def verify_origin(receipt):
    origin=receipt["fixture_origin"]
    if not isinstance(origin,dict) or set(origin)!={"commit","failures","report"} or origin["commit"]!=FDA_HEAD:
        raise ValueError("pinned fixture provenance required")
    report=origin["report"]
    now=timestamp(utc_stamp(report["finished_at"]))
    reproduced=collect_fixture(now,origin["failures"])
    if canonical(report)!=canonical(reproduced):
        raise ValueError("collector fixture replay mismatch")
    out,_=_normalize(reproduced,origin["failures"])
    if receipt["source"] not in out or canonical(out[receipt["source"]])!=canonical(receipt):
        raise ValueError("fixture projection mismatch")
