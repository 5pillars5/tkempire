"""Shared streaming budget, identical limits and fixed-bucket semantics."""
import time
from collections import Counter
import public_market_adapters as a
import decision_outcome_provenance as p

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

