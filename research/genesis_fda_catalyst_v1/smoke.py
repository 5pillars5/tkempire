"""Bounded one-shot public source schema smoke; no publication, no production writes."""
import argparse
import datetime as dt
import hashlib
import json
import os
import sys
from collector import PublicClient, collect, save_once, digest, UTC, RSS, SEC_MAP, FDA, query, date_value

CIK = "0000318154"  # Amgen, public known reference issuer; not a small-cap claim.
EXPECTED = {"FDA": {"FDA"}, "CT":{"CT"}, "RSS":{"RSS"}, "SEC":{"SEC_MAP","SEC_"+CIK}}
CATEGORIES = {"FDA":"FDA_SUBMISSION_APPROVED","CT":"PHASE3_RECORD_UPDATE",
              "RSS":"FDA_NEWS_REVIEW_REQUIRED","SEC":"ISSUER_FILING_REVIEW_REQUIRED"}

def probe(source, client, out, now=lambda: dt.datetime.now(UTC)):
    today=now().date()
    if source == "FDA":
        # Known historical range, avoids treating an upstream publishing lag as a transport outage.
        start,end=dt.date(2024,6,1),dt.date(2024,6,30)
    elif source == "RSS":
        start,end=today-dt.timedelta(days=31),today
    elif source == "SEC":
        start,end=today-dt.timedelta(days=31),today
    else:
        start,end=today-dt.timedelta(days=7),today
    report=collect(client,start,end,ciks=(CIK,) if source=="SEC" else (),
                   max_pages=1,now=now,sources=(source,))
    path, sha=save_once(out,report)
    if hashlib.sha256(path.read_bytes()).hexdigest()!=sha:
        raise ValueError("report readback hash mismatch")
    receipts=report["receipts"]
    for r in receipts:
        if digest(r["payload"])!=r["payload_sha256"]:
            raise ValueError("source receipt hash mismatch")
    rows=[e for e in report["events"] if e["category"]==CATEGORIES[source]]
    healthy=all(v["status"] in {"COMPLETE_QUERY","PARTIAL_QUERY"} for v in report["coverage"].values())
    received={r["source"] for r in receipts}
    expected=EXPECTED[source]
    valid=healthy and received==expected and set(report["coverage"])==expected and bool(rows)
    summary={"source":source,"verdict":"LIVE_SCHEMA_SMOKE_PASS" if valid else "LIVE_SCHEMA_SMOKE_NOT_QUALIFIED",
             "coverage":report["coverage"],"events":len(rows),"receipt_sha256":sha,
             "sources_received":sorted(received),"payload_hashes":[r["payload_sha256"] for r in receipts],
             "window":[start.isoformat(),end.isoformat()],"production":"UNCHANGED","historical_completeness":"NOT_VERIFIED"}
    if source=="RSS":
        summary["quarantined_items"] = report["coverage"].get("RSS", {}).get("quarantined_items", 0)
        summary["coverage_scope"] = "APPROVED_OFFICIAL_LINKS_ONLY"
    if source=="FDA" and receipts:
        summary["provider_last_updated"]=receipts[0]["payload"].get("meta",{}).get("last_updated")
    return summary, valid

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--source",choices=sorted(EXPECTED),required=True)
    p.add_argument("--out",required=True)
    args=p.parse_args()
    contact=os.environ.get("GENESIS_SEC_CONTACT")
    if args.source=="SEC" and not contact:
        print(json.dumps({"source":"SEC","verdict":"BLOCKED_CONTACT_NOT_CONFIGURED","production":"UNCHANGED"}))
        return 2
    try:
        summary,passed=probe(args.source,PublicClient(contact),args.out)
        print(json.dumps(summary,sort_keys=True))
        return 0 if passed else 2
    except Exception as e:
        print(json.dumps({"source":args.source,"verdict":"LIVE_SCHEMA_SMOKE_ERROR","error_type":type(e).__name__}))
        return 2

if __name__=="__main__":
    raise SystemExit(main())
