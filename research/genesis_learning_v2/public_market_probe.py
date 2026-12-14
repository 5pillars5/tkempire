"""One-shot public REST schema probe. No credentials or persistent writes."""
import json
import time
import urllib.request
import urllib.error
import resource
import public_market_adapters as a
import prospective_evidence as q

def get(url,body=None):
    request=urllib.request.Request(url,data=q.wire(body) if body is not None else None,
        headers={"Content-Type":"application/json","User-Agent":"GenesisResearchSchemaProbe/1"})
    with urllib.request.urlopen(request,timeout=8) as response:
        raw=response.read(a.MAX_METADATA+1)
        if len(raw)>a.MAX_METADATA:raise ValueError("BODY_CAP")
        return raw

def attempt(name,fn):
    start=time.monotonic()
    try:
        result=fn()
        print(json.dumps({"probe":name,"status":"PASS_SCHEMA_ONLY","elapsed_ms":round((time.monotonic()-start)*1000),**result},sort_keys=True))
    except Exception as e:
        print(json.dumps({"probe":name,"status":"HOLD","error_type":type(e).__name__,"http_status":getattr(e,"code",None),"elapsed_ms":round((time.monotonic()-start)*1000)}))

def hl():
    url="https://api.hyperliquid.xyz/info"
    raw=get(url,{"type":"meta"})
    m=a.metadata(raw,"HYPERLIQUID_PERP")
    quote=get(url,{"type":"l2Book","coin":"BTC"})
    d=a.decode_quote(quote,m["bindings"]["BTC"],"HL_REST_L2")
    return {"mapped":len(m["bindings"]),"missing":m["missing"],"metadata_bytes":len(raw),"quote_bytes":len(quote),"quote_sha256":d["raw_sha256"],"event_timestamp_present":d["exchange_event_ms"] is not None,"two_sided":d["top"] is not None}

def bus():
    url="https://api.binance.us/api/v3/"
    raw=get(url+"exchangeInfo")
    m=a.metadata(raw,"BINANCE_US_SPOT")
    quote=get(url+"ticker/bookTicker?symbol=BTCUSDT")
    d=a.decode_quote(quote,m["bindings"]["BTC"],"BUS_REST_TICKER")
    depth=get(url+"depth?symbol=BTCUSDT&limit=5")
    s=a.BinanceDepthSequence(m["bindings"]["BTC"],"public-probe",depth,"BTCUSDT")
    return {"mapped":len(m["bindings"]),"missing":m["missing"],"metadata_bytes":len(raw),"quote_bytes":len(quote),"quote_sha256":d["raw_sha256"],"event_timestamp_present":d["exchange_event_ms"] is not None,"two_sided":d["top"] is not None,"depth_bytes":len(depth),"depth_snapshot_sha256":s.snapshot_hash,"depth_bridge_verified":False}

if __name__=="__main__":
    attempt("hyperliquid_public_rest",hl)
    attempt("binance_us_public_rest",bus)
    print(json.dumps({"peak_rss_kib_linux":resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,"real_data_verdict":"DATA_NOT_QUALIFIED","execution_authority":"NONE"}))
