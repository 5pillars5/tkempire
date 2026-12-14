"""Public market evidence adapters v1: offline parsing and bounded observation.

No network, exchange credentials, orders, production paths or live integration.
Actual wire schemas, not fabricated common exchange sequence/time fields.
All observations remain unqualified for adaptive learning.
"""
from decimal import Decimal, localcontext
import base64
from pathlib import Path
import subprocess
import tempfile

import decision_outcome_provenance as p
import prospective_evidence as q

VERSION="GENESIS_PUBLIC_MARKET_ADAPTERS_V1"
MAX_METADATA=4*1024*1024
MAX_FRAME=32768
MAX_DEPTH_FRAME=2*1024*1024
MAX_LEVELS=5000
MAX_SESSIONS=30
MAX_FRAMES=12000
MAX_BYTES=32*1024*1024
MAX_PER_SECOND=100
MAX_SESSION_MS=120000
MAX_UNCERTAINTY_MS=100
MAX_SOURCE_AGE_MS=2000
MAX_CLOCK_DRIFT_MS=250
KINDS=("HL_BBO","HL_L2","HL_REST_L2","BUS_BOOK_TICKER","BUS_REST_TICKER")
ED25519_DER_PREFIX=bytes.fromhex("302a300506032b6570032100")

def need(ok,code):
    p.need(ok,code)

def integer(v,lo=0,hi=2**63-1):
    need(type(v) is int and lo<=v<=hi,"INTEGER_RANGE")
    return v

def metadata(raw,venue):
    """Return exact candidates for the frozen 15-asset universe; no alias fallback."""
    d=q.strict_json(raw,MAX_METADATA)
    need(type(d) is dict,"META_SCHEMA")
    key="universe" if venue=="HYPERLIQUID_PERP" else "symbols"
    need(venue in ("HYPERLIQUID_PERP","BINANCE_US_SPOT"),"VENUE")
    rows=d.get(key)
    need(type(rows) is list and len(rows)<=4096,"META_ROWS")
    names={};identity="name" if key=="universe" else "symbol"
    for r in rows:
        need(type(r) is dict and type(r.get(identity)) is str,"META_ID")
        name=r[identity]
        need(0<len(name)<=160 and name not in names,"META_DUPLICATE")
        names[name]=r
    bindings={};missing={}
    for asset in p.ASSETS:
        symbol=asset if key=="universe" else asset+"USDT"
        r=names.get(symbol)
        if r is None:
            missing[asset]="ABSENT_EXACT_SYMBOL";continue
        if key=="universe":
            if type(r.get("isDelisted",False)) is not bool:
                missing[asset]="DELIST_FLAG_UNKNOWN";continue
            if r.get("isDelisted",False):
                missing[asset]="DELISTED";continue
            if type(r.get("szDecimals")) is not int or not 0<=r["szDecimals"]<=12:
                missing[asset]="SIZE_PRECISION_UNKNOWN";continue
            # The metadata alone does not attest collateral/price denomination.
            # Never convert a perpetual price into a spot or cash fill.
            price_unit="PERP_NATIVE_PRICE"
            settlement="UNVERIFIED"
        else:
            if r.get("baseAsset")!=asset or r.get("quoteAsset")!="USDT":
                missing[asset]="SYMBOL_ASSET_MISMATCH";continue
            if r.get("status")!="TRADING" or r.get("isSpotTradingAllowed") is not True:
                missing[asset]="NOT_ACTIVE_SPOT";continue
            price_unit="USDT";settlement="SPOT_USDT"
        bindings[asset]={"venue":venue,"asset":asset,"instrument":symbol,
             "price_unit":price_unit,"settlement":settlement,
             "metadata_sha256":q.sha(raw),"metadata_authenticity":"UNATTESTED"}
    return {"bindings":bindings,"missing":missing,"metadata_sha256":q.sha(raw)}

def binding_check(b):
    p.fields(b,"venue asset instrument price_unit settlement metadata_sha256 metadata_authenticity")
    a=b["asset"];need(a in p.ASSETS,"ASSET")
    p.pin(b["metadata_sha256"])
    need(b["metadata_authenticity"]=="UNATTESTED","META_AUTHORITY")
    if b["venue"]=="HYPERLIQUID_PERP":
        need(b["instrument"]==a and b["price_unit"]=="PERP_NATIVE_PRICE" and
             b["settlement"]=="UNVERIFIED","PERP_BINDING")
    elif b["venue"]=="BINANCE_US_SPOT":
        need(b["instrument"]==a+"USDT" and b["price_unit"]=="USDT" and
             b["settlement"]=="SPOT_USDT","SPOT_BINDING")
    else:
        raise p.Unqualified("VENUE")
    return b

def level_hl(v):
    p.fields(v,"px sz n")
    integer(v["n"],1,2**31-1)
    return p.number(v["px"],positive=True),p.number(v["sz"],positive=True)

def levels_hl(rows,descending):
    need(type(rows) is list and len(rows)<=20,"HL_DEPTH_LEVEL_LIMIT")
    levels=[level_hl(v) for v in rows]
    need(all((a[0]>b[0] if descending else a[0]<b[0])
             for a,b in zip(levels,levels[1:])),"HL_DEPTH_ORDER")
    return levels

def top_pair(b,a):
    if b is None or a is None:
        return None
    need(b[0]<=a[0],"CROSSED_BOOK")
    if b[1]<=0 or a[1]<=0:return None
    return {"bid":str(b[0]),"bid_size":str(b[1]),"ask":str(a[0]),"ask_size":str(a[1])}

def decode_quote(raw,binding,kind):
    binding_check(binding)
    need(kind in KINDS,"QUOTE_KIND")
    d=q.strict_json(raw,MAX_FRAME)
    t=u=None
    if kind.startswith("HL_"):
        need(binding["venue"]=="HYPERLIQUID_PERP","QUOTE_VENUE")
        if kind!="HL_REST_L2":
            p.fields(d,"channel data")
            need(d["channel"]==("bbo" if kind=="HL_BBO" else "l2Book"),"HL_CHANNEL")
            d=d["data"]
        p.fields(d,"coin time bbo" if kind=="HL_BBO" else "coin time levels")
        need(d["coin"]==binding["instrument"],"QUOTE_INSTRUMENT")
        t=p.ms(d["time"])
        sides=d["bbo" if kind=="HL_BBO" else "levels"]
        need(type(sides) is list and len(sides)==2,"QUOTE_SIDES")
        if kind=="HL_BBO":
            b,a=[None if v is None else level_hl(v) for v in sides]
        else:
            bs,az=levels_hl(sides[0],True),levels_hl(sides[1],False)
            b=bs[0] if bs else None;a=az[0] if az else None
        continuity="NO_EXCHANGE_SEQUENCE"
    else:
        need(binding["venue"]=="BINANCE_US_SPOT","QUOTE_VENUE")
        if kind=="BUS_BOOK_TICKER":
            p.fields(d,"u s b B a A")
            need(d["s"]==binding["instrument"],"QUOTE_INSTRUMENT")
            u=integer(d["u"],1)
            keys=("b","B","a","A")
            continuity="UPDATE_ID_NONCONTIGUOUS_NO_EVENT_TIME"
        else:
            p.fields(d,"symbol bidPrice bidQty askPrice askQty")
            need(d["symbol"]==binding["instrument"],"QUOTE_INSTRUMENT")
            keys=("bidPrice","bidQty","askPrice","askQty")
            continuity="REST_SNAPSHOT_NO_EVENT_TIME_OR_SEQUENCE"
        x,y,z,w=[p.number(d[k],nonnegative=True) for k in keys]
        b=(x,y) if x>0 and y>0 else None
        a=(z,w) if z>0 and w>0 else None
    return {"kind":kind,"binding":binding.copy(),"exchange_event_ms":t,
            "exchange_update_id":u,"continuity":continuity,"top":top_pair(b,a),
            "raw_sha256":q.sha(raw),"raw_bytes":len(raw),
            "raw_b64":base64.b64encode(raw).decode("ascii"),
            "source_authenticity":"UNATTESTED","adaptive_learning_eligible":False}

def receipt(wall_ms,mono_ns,epoch,uncertainty_ms):
    c=q.clock(wall_ms,mono_ns,epoch)
    integer(uncertainty_ms,0,MAX_UNCERTAINTY_MS)
    return {**c,"uncertainty_ms":uncertainty_ms,"clock_attestation":"UNATTESTED"}

def receipt_check(c):
    p.fields(c,"wall_ms mono_ns epoch uncertainty_ms clock_attestation")
    need(c==receipt(c["wall_ms"],c["mono_ns"],c["epoch"],c["uncertainty_ms"]),"CLOCK_RECEIPT")
    return c

def clock_order(a,b):
    receipt_check(a);receipt_check(b)
    need(a["epoch"]==b["epoch"],"CLOCK_EPOCH_CHANGED")
    need(b["wall_ms"]>=a["wall_ms"] and b["mono_ns"]>=a["mono_ns"],"CLOCK_REGRESSION")
    diff=abs((b["wall_ms"]-a["wall_ms"])*1000000-(b["mono_ns"]-a["mono_ns"]))
    need(diff<=MAX_CLOCK_DRIFT_MS*1000000,"CLOCK_DRIFT")

class Budget:
    """Shared fixture budget; a breach is sticky, never silent sampling."""
    def __init__(self):
        self.sessions=set();self.frames=0;self.bytes=0;self.failed=False
        self.start=None;self.last=None;self.bucket=None;self.bucket_count=0
    def fail(self,code):
        self.failed=True;raise p.Unqualified(code)
    def begin(self,session_id):
        need(not self.failed,"BUDGET_LATCHED")
        p.ident(session_id)
        if session_id in self.sessions or len(self.sessions)>=MAX_SESSIONS:
            self.fail("SESSION_ID_OR_CAP")
        self.sessions.add(session_id)
    def charge(self,raw,c):
        need(not self.failed,"BUDGET_LATCHED")
        try:
            receipt_check(c)
            if self.last:clock_order(self.last,c)
            if self.start is None:self.start=c
            self.last=c
            if type(raw) is not bytes or not 0<len(raw)<=MAX_FRAME:
                self.fail("FRAME_CAP")
            bucket=(c["mono_ns"]-self.start["mono_ns"])//1000000000
            if bucket!=self.bucket:self.bucket=bucket;self.bucket_count=0
            if (self.frames+1>MAX_FRAMES or self.bytes+len(raw)>MAX_BYTES or
                self.bucket_count+1>MAX_PER_SECOND):
                self.fail("RESOURCE_CAP")
            self.frames+=1;self.bytes+=len(raw);self.bucket_count+=1
        except BaseException:
            self.failed=True;raise
    def report(self):
        return {"sessions":len(self.sessions),"frames":self.frames,"raw_bytes":self.bytes,
                "budget_latched":self.failed,"memory_and_disk_certified":False}

class ObservationSession:
    """Per connection/stream identity, not an exchange gap-free attestation.

    A disconnect ends this object irreversibly. Reconnect with a new ID and a
    new observation window; never backfill missing BBO from a fresh snapshot.
    """
    def __init__(self,binding,kind,session_id,opened,budget):
        binding_check(binding);receipt_check(opened)
        need(kind in KINDS and kind not in ("HL_REST_L2","BUS_REST_TICKER"),"STREAM_KIND")
        need(kind.startswith("HL_")== (binding["venue"]=="HYPERLIQUID_PERP"),"STREAM_VENUE")
        budget.begin(session_id)
        self.binding=binding.copy();self.kind=kind;self.id=session_id;self.budget=budget
        self.opened=opened.copy();self.last=opened.copy();self.event=None;self.update=None
        self.last_hash=None;self.index=0;self.closed=False;self.reason=None
    def end(self,reason):
        self.closed=True;self.reason=reason
    def ingest(self,raw,c):
        need(not self.closed,"SESSION_ENDED")
        try:
            self.budget.charge(raw,c)
            clock_order(self.last,c)
            need(c["mono_ns"]-self.opened["mono_ns"]<=MAX_SESSION_MS*1000000,"SESSION_DURATION")
            d=decode_quote(raw,self.binding,self.kind)
            t,u=d["exchange_event_ms"],d["exchange_update_id"]
            if t is not None:
                # Conservative interval: the entire uncertainty band must
                # place the venue event no later than receipt and age bounded.
                need(t<=c["wall_ms"]-c["uncertainty_ms"] and
                     c["wall_ms"]+c["uncertainty_ms"]-t<=MAX_SOURCE_AGE_MS,"SOURCE_CLOCK_UNCERTAIN_OR_STALE")
                need(self.event is None or t>=self.event,"SOURCE_TIME_REGRESSION")
            if u is not None:
                need(self.update is None or u>=self.update,"UPDATE_ID_REGRESSION")
                if self.update==u:
                    need(d["raw_sha256"]==self.last_hash,"SAME_UPDATE_DIFFERENT_BYTES")
            duplicate=self.last_hash==d["raw_sha256"]
            self.last=c.copy();self.event=t;self.update=u;self.last_hash=d["raw_sha256"]
            self.index+=1
            return {**d,"session_id":self.id,"local_observation_index":self.index,
                "receipt":c.copy(),"duplicate_bytes":duplicate,
                "time_basis":"VENUE_EVENT_AND_UNATTESTED_RECEIPT" if t is not None else "RECEIPT_ONLY",
                "exchange_gap_free":False,"research_status":"OBSERVATION_ONLY"}
        except BaseException:
            self.end("INVALID_OR_RESOURCE_GAP");raise

def depth_levels(rows,descending=None):
    need(type(rows) is list and len(rows)<=MAX_LEVELS,"DEPTH_LEVEL_CAP")
    result=[]
    for r in rows:
        need(type(r) is list and len(r)==2,"DEPTH_LEVEL")
        result.append((p.number(r[0],positive=True),p.number(r[1],nonnegative=True)))
    need(len({x[0] for x in result})==len(result),"DEPTH_DUPLICATE_PRICE")
    if descending is not None:
        need(all(x[1]>0 for x in result),"SNAPSHOT_ZERO")
        need(all((a[0]>b[0] if descending else a[0]<b[0])
                 for a,b in zip(result,result[1:])),"SNAPSHOT_ORDER")
    return result

class BinanceDepthSequence:
    """Validate snapshot bridge and diff intervals, NOT reconstruct an order book.

    REST snapshot symbol is bound by request context; response has no symbol.
    No top-of-book prices emitted from a truncated/partially reconstructed book.
    First bridge covers snapshot lastUpdateId + 1; subsequent intervals must
    begin at the preceding final update ID + 1 (Binance.US specification).
    """
    def __init__(self,binding,session_id,snapshot_raw,request_symbol):
        binding_check(binding);p.ident(session_id)
        need(binding["venue"]=="BINANCE_US_SPOT" and request_symbol==binding["instrument"],"DEPTH_REQUEST_BINDING")
        d=q.strict_json(snapshot_raw,MAX_DEPTH_FRAME)
        p.fields(d,"lastUpdateId bids asks")
        self.last=integer(d["lastUpdateId"],1)
        b,a=depth_levels(d["bids"],True),depth_levels(d["asks"],False)
        if b and a:need(b[0][0]<=a[0][0],"CROSSED_BOOK")
        self.symbol=request_symbol;self.session_id=session_id;self.bridged=False;self.invalid=False
        self.event=None;self.snapshot_hash=q.sha(snapshot_raw);self.frames=0;self.bytes=len(snapshot_raw)
    def end(self):
        self.invalid=True
    def apply(self,raw):
        need(not self.invalid,"DEPTH_RESYNC_REQUIRED")
        try:
            need(self.frames<MAX_FRAMES and type(raw) is bytes and self.bytes+len(raw)<=MAX_BYTES,"DEPTH_BUDGET")
            self.frames+=1;self.bytes+=len(raw)
            d=q.strict_json(raw,MAX_DEPTH_FRAME)
            p.fields(d,"e E s U u b a")
            need(d["e"]=="depthUpdate" and d["s"]==self.symbol,"DEPTH_INSTRUMENT")
            first,last=integer(d["U"],1),integer(d["u"],1)
            t=p.ms(d["E"]);need(first<=last,"DEPTH_INTERVAL")
            depth_levels(d["b"]);depth_levels(d["a"])
            if last<=self.last:return "STALE_OR_DUPLICATE_IGNORED"
            need(self.event is None or t>=self.event,"DEPTH_TIME_REGRESSION")
            boundary=self.last+1
            need((first==boundary if self.bridged else first<=boundary<=last),"DEPTH_SEQUENCE_GAP")
            self.last=last;self.event=t;self.bridged=True
            return "INTERVAL_ACCEPTED_NOT_BOOK_PROOF"
        except BaseException:
            self.end();raise

def verify_checkpoint(public_der,expected_key_sha256,claim,signature,expected,now_ms):
    """Ed25519 authenticity against independently pinned public key/expectation.

    No signing key accepted. A signature authenticates the signed claim, not
    the truth of exchange data or the accuracy of the signer's clock.
    Only a bounded offline verifier; no network or credential use.
    """
    p.pin(expected_key_sha256)
    need(type(public_der) is bytes and len(public_der)==44 and
         public_der.startswith(ED25519_DER_PREFIX) and q.sha(public_der)==expected_key_sha256,"ATTESTER_KEY_PIN")
    need(type(signature) is bytes and len(signature)==64,"ATTESTER_SIGNATURE_SIZE")
    p.fields(claim,"schema authority_id plan_sha256 policy_sha256 source_manifest_sha256 event_count tip_sha256 issued_ms challenge")
    p.fields(expected,"authority_id plan_sha256 policy_sha256 source_manifest_sha256 event_count tip_sha256 challenge max_age_ms")
    need(claim["schema"]==VERSION,"ATTESTATION_SCHEMA")
    p.ident(claim["authority_id"])
    for k in ("plan_sha256","policy_sha256","source_manifest_sha256","tip_sha256","challenge"):
        p.pin(claim[k])
    integer(claim["event_count"],1,MAX_FRAMES)
    integer(expected["event_count"],1,MAX_FRAMES)
    for k in ("authority_id","plan_sha256","policy_sha256","source_manifest_sha256","event_count","tip_sha256","challenge"):
        need(claim[k]==expected[k],"ATTESTATION_EXPECTATION")
    age=p.ms(now_ms)-p.ms(claim["issued_ms"])
    need(0<=age<=integer(expected["max_age_ms"],1,300000),"ATTESTATION_AGE")
    message=wire_claim(claim)
    with tempfile.TemporaryDirectory(prefix="genesis-attestation-fixture-") as td:
        root=Path(td)
        key=root/"key.der";msg=root/"message";sig=root/"signature"
        key.write_bytes(public_der);msg.write_bytes(message);sig.write_bytes(signature)
        try:
            result=subprocess.run(["/usr/bin/openssl","pkeyutl","-verify","-pubin",
                "-keyform","DER","-inkey",str(key),"-rawin","-in",str(msg),"-sigfile",str(sig)],
                stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                timeout=5,check=False,env={"PATH":"/usr/bin:/bin","LC_ALL":"C"})
        except (OSError,subprocess.TimeoutExpired):
            raise p.Unqualified("ATTESTATION_VERIFIER_UNAVAILABLE") from None
    need(result.returncode==0,"ATTESTATION_BAD_SIGNATURE")
    return {"signature_valid":True,"key_sha256":expected_key_sha256,
        "claim_sha256":q.sha(message),"source_truth_verified":False,
        "trusted_time_verified":False,"adaptive_learning_eligible_rows":0,
        "execution_authority":"NONE"}

def wire_claim(claim):
    return b"GENESIS_PUBLIC_MARKET_CHECKPOINT_V1\n"+q.wire(claim)
