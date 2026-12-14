"""Point-in-time issuer screening and descriptive outcome arithmetic, research only.

The input records are evidence contracts, not an assertion that a provider has
been qualified. No data ingestion, prediction, execution or publication.
"""
import datetime as dt
from decimal import Decimal, InvalidOperation
import re
from collector import UTC, timestamp, norm

SCHEMA = "GENESIS_FDA_OUTCOME_FIXTURE_V1"
def ts(value):
    if not isinstance(value, str):
        raise ValueError("offset-aware timestamp required")
    return timestamp(value)

def sha(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{64}", value):
        raise ValueError("missing evidence receipt digest")
    return value

def num(value, *, positive=True):
    if isinstance(value, bool) or not isinstance(value, (str, int, Decimal)):
        raise ValueError("decimal input required")
    try:
        d = Decimal(value)
    except InvalidOperation as exc:
        raise ValueError("invalid decimal") from exc
    if not d.is_finite() or (d <= 0 if positive else d < 0):
        raise ValueError("invalid numeric range")
    return d

def result(status, **fields):
    return {"schema": SCHEMA, "status": status, "research_only": True, **fields}

def qualify_issuer(sponsor, anchor, identities, valuations):
    """Historical identity as actually knowable at anchor; never infer from current ticker map.

    Effective end is exclusive. Known_at is the evidence availability time,
    not the effective date. A valuation must cover all issuer equity classes,
    use USD and be on a consistent share/price basis. No forward fills.
    """
    a = ts(anchor)
    if not isinstance(sponsor, str) or not norm(sponsor):
        raise ValueError("sponsor required")
    matches = []
    for r in identities:
        if norm(r["sponsor"]) != norm(sponsor):
            continue
        start, known = ts(r["effective_from"]), ts(r["known_at"])
        end = ts(r["effective_to"]) if r["effective_to"] is not None else None
        if end is not None and end <= start:
            raise ValueError("invalid effective interval")
        if not (start <= a and (end is None or a < end) and known <= a):
            continue
        if not re.fullmatch(r"[0-9]{10}", r["cik"]) or int(r["cik"]) == 0:
            raise ValueError("invalid CIK")
        if not re.fullmatch(r"[A-Z0-9.-]{1,15}", r["ticker"]) or not r["security_id"]:
            raise ValueError("invalid security identity")
        if r["relationship"] not in {"SPONSOR_IS_ISSUER", "DOCUMENTED_ECONOMIC_RIGHTS"}:
            continue
        sha(r["evidence_sha256"])
        matches.append(r)
    if len(matches) != 1:
        return result("IDENTITY_AMBIGUOUS" if matches else "IDENTITY_UNQUALIFIED")
    identity = matches[0]
    candidates = []
    for v in valuations:
        if v["cik"] != identity["cik"] or v["security_id"] != identity["security_id"]:
            continue
        at, known = ts(v["as_of"]), ts(v["known_at"])
        if not (at <= known <= a) or a - at > dt.timedelta(days=5):
            continue
        if v["currency"] != "USD" or v["basis"] != "TOTAL_ISSUER_EQUITY_MARKET_CAP":
            continue
        sha(v["evidence_sha256"])
        cap, liquidity = num(v["market_cap_usd"]), num(v["median_daily_dollar_volume_usd"], positive=False)
        candidates.append((at, known, cap, liquidity, v["evidence_sha256"]))
    if not candidates:
        return result("VALUATION_UNQUALIFIED", cik=identity["cik"], ticker=identity["ticker"])
    latest = max((x[0], x[1]) for x in candidates)
    best = {x for x in candidates if x[:2] == latest}
    if len(best) != 1:
        return result("VALUATION_AMBIGUOUS", cik=identity["cik"], ticker=identity["ticker"])
    at, known, cap, liquidity, receipt = next(iter(best))
    # Half-open proposed filters: 50M <= micro < 300M; 300M <= small <= 2B.
    band = "MICRO_CAP" if 50_000_000 <= cap < 300_000_000 else "SMALL_CAP" if 300_000_000 <= cap <= 2_000_000_000 else "OUTSIDE_TARGET"
    return result("IDENTITY_VALUATION_FIXTURE_QUALIFIED", cik=identity["cik"], ticker=identity["ticker"],
                  security_id=identity["security_id"], band=band,
                  sponsor_key=norm(sponsor), qualification_anchor=a.isoformat(),
                  market_cap_usd=str(cap), median_daily_dollar_volume_usd=str(liquidity),
                  valuation_as_of=at.isoformat(), valuation_known_at=known.isoformat(),
                  identity_evidence_sha256=identity["evidence_sha256"], valuation_evidence_sha256=receipt,
                  liquidity_qualified=False, live_provider_qualified=False)

def event_anchor(event):
    """Earliest usable event availability is never earlier than actual receipt."""
    sha(event["publication_evidence_sha256"])
    sha(event["observation_evidence_sha256"])
    public, observed = ts(event["published_at"]), ts(event["observed_at"])
    if observed < public:
        raise ValueError("receipt precedes verified publication")
    return observed

def outcome(event, identity, schedule, prices, benchmark, *, horizon_bars, as_of):
    """Close-to-close descriptive return from first scheduled close AFTER receipt.

    schedule is a pre-validated ordered exchange-session/bar calendar (UTC).
    The baseline is a later close, not the reaction before receipt or a
    guaranteed fill. Both assets must have the exact scheduled endpoints.
    All intervening points must be present and tradable; do not bridge halts
    or delistings. Adjustments must use the same certified basis per series.
    """
    a, cutoff = event_anchor(event), ts(as_of)
    if identity.get("status") != "IDENTITY_VALUATION_FIXTURE_QUALIFIED":
        return result("IDENTITY_NOT_QUALIFIED")
    sponsor = event.get("sponsor")
    if (not isinstance(sponsor, str) or not norm(sponsor) or identity.get("sponsor_key") != norm(sponsor)
            or identity.get("qualification_anchor") != a.isoformat()):
        return result("IDENTITY_EVENT_BINDING_MISMATCH")
    if identity.get("band") not in {"MICRO_CAP", "SMALL_CAP"}:
        return result("OUTSIDE_TARGET")
    if cutoff < a or type(horizon_bars) is not int or not 1 <= horizon_bars <= 200:
        raise ValueError("invalid outcome horizon/cutoff")
    timeline = [ts(t) for t in schedule["closes"]]
    sha(schedule["evidence_sha256"])
    if not timeline or timeline != sorted(set(timeline)):
        raise ValueError("calendar must be strictly ordered")
    after = [t for t in timeline if t > a]
    if len(after) <= horizon_bars:
        return result("CALENDAR_INCOMPLETE")
    targets = after[:horizon_bars+1]
    if targets[-1] > cutoff:
        return result("NOT_MATURE")
    def read(series, expected_security):
        if series["security_id"] != expected_security or series["basis"] != "VERIFIED_SPLIT_DIVIDEND_ADJUSTED_USD":
            raise ValueError("security or adjustment basis mismatch")
        sha(series["evidence_sha256"])
        if not series["adjustment_basis_id"]:
            raise ValueError("adjustment basis identifier missing")
        rows = {}
        for r in series["bars"]:
            t = ts(r["close_at"])
            if t in rows:
                raise ValueError("duplicate bar")
            rows[t] = r
        values = []
        availability = []
        for t in targets:
            r = rows.get(t)
            if r is None:
                return None, None, "MISSING_SCHEDULED_BAR"
            if r["tradable"] is not True:
                return None, None, "HALT_OR_NONTRADABLE"
            known = ts(r["available_at"])
            if not t <= known <= cutoff:
                return None, None, "PRICE_NOT_AVAILABLE"
            values.append(num(r["adjusted_close"]))
            availability.append(known)
        return values, availability, None
    if benchmark["security_id"] == identity["security_id"]:
        raise ValueError("benchmark must be independent")
    equity, ea, err = read(prices, identity["security_id"])
    if err:
        return result(err, series="EQUITY")
    control, ca, err = read(benchmark, benchmark["security_id"])
    if err:
        return result(err, series="BENCHMARK")
    stock_return = equity[-1] / equity[0] - 1
    benchmark_return = control[-1] / control[0] - 1
    return result("DESCRIPTIVE_FIXTURE_OUTCOME", event_id=event["id"],
                  event_observed_at=a.isoformat(), entry_close=targets[0].isoformat(), exit_close=targets[-1].isoformat(),
                  label_available_at=max(ea+ca).isoformat(), horizon_bars=horizon_bars,
                  stock_return=str(stock_return), benchmark_return=str(benchmark_return),
                  excess_return=str(stock_return-benchmark_return),
                  security_id=identity["security_id"], benchmark_id=benchmark["security_id"],
                  calendar_sha256=schedule["evidence_sha256"], equity_sha256=prices["evidence_sha256"],
                  benchmark_sha256=benchmark["evidence_sha256"],
                  live_provider_qualified=False, executable=False)

def training_partition(outcomes, split_at):
    """Chronological split: outcomes spanning cutoff are embargoed, never training labels."""
    split = ts(split_at)
    train, holdout, embargo, excluded = [], [], [], []
    seen = set()
    for r in outcomes:
        if r.get("status") != "DESCRIPTIVE_FIXTURE_OUTCOME":
            excluded.append(r)
            continue
        key = (r["event_id"], r["security_id"], r["horizon_bars"])
        if key in seen:
            raise ValueError("duplicate event outcome")
        seen.add(key)
        entry, exit_, known = ts(r["entry_close"]), ts(r["exit_close"]), ts(r["label_available_at"])
        observed = ts(r["event_observed_at"])
        if not observed < entry < exit_ <= known:
            raise ValueError("invalid outcome chronology")
        if known < split:
            train.append(r)
        elif observed >= split:
            holdout.append(r)
        else:
            embargo.append(r)
    return {"train": train, "holdout": holdout, "embargo": embargo, "excluded": excluded}
