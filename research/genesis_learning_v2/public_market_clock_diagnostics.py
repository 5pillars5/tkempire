"""Offline clock diagnostics for public observations, never clock attestation."""
from collections import Counter
import public_market_adapters as a
import decision_outcome_provenance as p

class ClockDiagnostics:
    def __init__(self):
        self.counts=Counter()
        self.minimum=None
        self.maximum=None

    def observe(self,event_ms,receipt):
        a.receipt_check(receipt)
        if event_ms is None:
            code="RECEIPT_ONLY"
        else:
            event=p.ms(event_ms)
            age=receipt["wall_ms"]-event
            uncertainty=receipt["uncertainty_ms"]
            self.minimum=age if self.minimum is None else min(self.minimum,age)
            self.maximum=age if self.maximum is None else max(self.maximum,age)
            if age<0:
                code="EVENT_AFTER_LOCAL_RECEIPT"
            elif age<uncertainty:
                code="UNCERTAINTY_INTERVAL_OVERLAP"
            elif age+uncertainty>a.MAX_SOURCE_AGE_MS:
                code="SOURCE_AGE_EXCEEDED"
            else:
                code="ACCEPTED_ASSUMED_BOUND"
        self.counts[code]+=1
        return code

    def report(self):
        n=sum(self.counts.values())
        receipt=self.counts["RECEIPT_ONLY"]
        accepted=self.counts["ACCEPTED_ASSUMED_BOUND"]
        rejected=n-receipt-accepted
        status=("HOLD" if not n or rejected else
                "RECEIPT_ONLY" if receipt==n else
                "HOLD_MIXED_TIME_BASIS" if receipt else
                "OBSERVED_UNATTESTED")
        return {"clock_accepted":accepted,"clock_rejected":rejected,
                "receipt_only_frames":receipt,"clock_status":status,
                "clock_reason_counts":dict(self.counts),
                "receipt_minus_event_ms_min":self.minimum,
                "receipt_minus_event_ms_max":self.maximum,
                "trusted_clock_verified":False}

def server_time_bracket(server_ms,before,after):
    """Diagnostic offset interval, conditional on server time sampled in request.

    The HTTP response and local receipt clocks are not independent attestations.
    Do not apply this interval as a correction or adjust any eligibility bound.
    """
    server=p.ms(server_ms)
    a.clock_order(before,after)
    return {"server_minus_local_lower_ms":server-after["wall_ms"],
            "server_minus_local_upper_ms":server-before["wall_ms"],
            "round_trip_ms":round((after["mono_ns"]-before["mono_ns"])/1000000,3),
            "trusted_clock_verified":False,"applied_clock_correction_ms":0}
