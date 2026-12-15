"""Build signed synthetic runs from the authority-selected prior bundle."""
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from private_spool import canonical,digest,validate,strict_json,SOURCES
from signed_archive import DOMAIN,ZERO,epoch_ok,verify_current,verify_candidate
from phase6_fixtures import make_run
from phase6_archive import require_phase6

def sign_run(private,*,epoch,previous,previous_raw,now,failures=()):
    if not isinstance(private,Ed25519PrivateKey):
        raise ValueError("fixture signer required")
    if (previous is None)!=(previous_raw is None):
        raise ValueError("explicit prior anchor and bundle required")
    old=None;old_receipts={}
    if previous is not None:
        old=verify_current(previous_raw,private.public_key(),previous)
        require_phase6(previous_raw)
        old_receipts=strict_json(previous_raw)["body"]["receipts"]
    good,bad,journal=make_run(now,failures)
    entries={};receipts={}
    for source in SOURCES:
        if source in good:
            r=good[source];h=digest(canonical(r));receipts[h]=r
            entries[source]={"status":r["coverage"],"observed_at":r["observed_at"],"receipt_sha256":h,
                "rows":validate(r,now),"retained":False,"market_cap":"UNKNOWN","outcomes":"UNQUALIFIED"}
        else:
            prior=old["sources"][source] if old else None
            h=prior["receipt_sha256"] if prior else None
            if h is not None:receipts[h]=old_receipts[h]
            entries[source]={"status":bad[source],"observed_at":prior["observed_at"] if prior else None,
                "receipt_sha256":h,"rows":prior["rows"] if prior else [],"retained":h is not None,
                "market_cap":"UNKNOWN","outcomes":"UNQUALIFIED"}
    gen={"mode":"SYNTHETIC_ONLY","generated_at":now.isoformat().replace("+00:00","Z"),"sources":entries,
         "publication":"DISABLED","execution":"DISABLED","run_journal":journal}
    body={"version":1,"mode":"SYNTHETIC_ONLY","epoch":epoch_ok(epoch),
          "sequence":1 if previous is None else previous.sequence+1,
          "previous_sha256":ZERO if previous is None else previous.bundle_sha256,
          "generation":gen,"receipts":receipts}
    raw=canonical({"body":body,"signature":private.sign(DOMAIN+canonical(body)).hex()})
    verify_candidate(raw,private.public_key(),epoch=epoch,previous=previous)
    require_phase6(raw,previous=old,transition=True)
    return raw
