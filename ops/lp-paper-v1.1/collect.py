"""Explicit, read-only collection into a separate immutable evidence directory."""
import argparse
import json
import os
from pathlib import Path
import tempfile
import time

from lp_integrity import POOL, PRICE_POOL, MAX_GAP, validate


def fn(name, out, inputs=()):
    return {"name": name, "type": "function", "stateMutability": "view",
            "inputs": [{"name": "arg" + str(i), "type": t} for i, t in enumerate(inputs)],
            "outputs": [{"name": "ret" + str(i), "type": t} for i, t in enumerate(out)]}


POOL_ABI = [fn("slot0", ("uint160", "int24", "uint16", "uint16", "uint16", "bool"))]
POOL_ABI += [fn(n, ("address",)) for n in ("token0", "token1", "gauge", "factory")]
POOL_ABI += [fn(n, ("uint256",)) for n in ("feeGrowthGlobal0X128", "feeGrowthGlobal1X128",
                                           "rewardGrowthGlobalX128", "rewardRate", "rewardReserve", "periodFinish")]
POOL_ABI += [fn(n, (t,)) for n, t in (("liquidity", "uint128"), ("stakedLiquidity", "uint128"),
                                      ("lastUpdated", "uint32"), ("tickSpacing", "int24"),
                                      ("fee", "uint24"), ("unstakedFee", "uint24"))]
GAUGE_ABI = [fn(n, ("address",)) for n in ("pool", "rewardToken", "gaugeFactory", "voter")]
GAUGE_ABI += [fn(n, ("uint256",)) for n in ("rewardRate", "periodFinish")]
FACTORY_ABI = [fn("penaltyRate", ("uint256",)), fn("minStakeTimes", ("uint256",), ("address",))]
VOTER_ABI = [fn("isAlive", ("bool",), ("address",))]
TOKEN_ABI = [fn("symbol", ("string",)), fn("decimals", ("uint8",))]
EVENTS = {
    "Swap(address,address,int256,int256,uint160,uint128,int24)": "Swap",
    "Flash(address,address,uint256,uint256,uint256,uint256)": "Flash",
    "Collect(address,address,int24,int24,uint128,uint128)": "Collect",
    "CollectFees(address,uint128,uint128)": "CollectFees",
    "ClaimRewards(address,uint256)": "ClaimRewards",
    "EarlyWithdrawPenalty(address,uint256,uint256)": "EarlyWithdrawPenalty",
    "ClaimFees(address,uint256,uint256)": "ClaimFees",
}


def hexval(x):
    return "0x" + bytes(x).hex()


def immutable_write(directory, name, payload):
    encoded = (json.dumps(payload, sort_keys=True, separators=(",", ":")) + "\n").encode()
    destination = directory / name
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as f:
        temp = Path(f.name)
        f.write(encoded)
        f.flush()
        os.fsync(f.fileno())
    try:
        try:
            os.link(temp, destination)
        except FileExistsError:
            if destination.read_bytes() != encoded:
                raise ValueError("immutable_evidence_conflict")
        fd = os.open(directory, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    finally:
        temp.unlink(missing_ok=True)


def safe_directory(path):
    path = path.resolve()
    legacy = os.environ.get("LP_STATE_DIR")
    if ("lp-paper-data" in path.parts or "lp-paper-v1" in path.parts or
            (legacy and (path == Path(legacy).resolve() or Path(legacy).resolve() in path.parents))):
        raise ValueError("legacy_path_forbidden")
    if any((path / f).exists() for f in ("lp_state.json", "lp_log.csv", "REPORT.txt")):
        raise ValueError("legacy_files_present")
    path.mkdir(parents=True, exist_ok=True)
    return path


def collect(w3, previous=None, block="finalized"):
    if w3.eth.chain_id != 8453:
        raise ValueError("wrong_chain")
    finalized = w3.eth.get_block("finalized")
    header = finalized if block == "finalized" else w3.eth.get_block(block)
    if header["number"] > finalized["number"]:
        raise ValueError("block_not_finalized")
    number, ts, block_hash = header["number"], header["timestamp"], hexval(header["hash"])
    if previous and number <= previous["block"]:
        raise ValueError("nonadvancing_block")
    if previous and hexval(w3.eth.get_block(previous["block"])["hash"]) != previous["hash"]:
        raise ValueError("previous_block_reorg")
    def contract(address, abi):
        return w3.eth.contract(address=w3.to_checksum_address(address), abi=abi)
    def read(c, name, *args):
        return getattr(c.functions, name)(*args).call(block_identifier=number)
    def token(address):
        c = contract(address, TOKEN_ABI)
        return read(c, "symbol").upper(), read(c, "decimals")
    def fingerprint(address):
        code = bytes(w3.eth.get_code(w3.to_checksum_address(address), block_identifier=number))
        if not code:
            raise ValueError("missing_contract_code")
        result = {"runtime": hexval(w3.keccak(code))}
        # Canonical EIP-1167 clone runtime: bind implementation bytecode too.
        if len(code) == 45 and code[:10].hex() == "363d3d373d3d3d363d73" and code[30:].hex() == "5af43d82803e903d91602b57fd5bf3":
            impl = "0x" + code[10:30].hex()
            impl_code = w3.eth.get_code(w3.to_checksum_address(impl), block_identifier=number)
            if not impl_code:
                raise ValueError("missing_implementation")
            result.update(implementation=impl, implementation_hash=hexval(w3.keccak(impl_code)))
        return result
    pool = contract(POOL, POOL_ABI)
    gauge_addr = read(pool, "gauge").lower()
    factory_addr = read(pool, "factory").lower()
    gauge = contract(gauge_addr, GAUGE_ABI)
    if read(gauge, "pool").lower() != POOL:
        raise ValueError("wrong_gauge_pool")
    factory = read(gauge, "gaugeFactory").lower()
    voter = read(gauge, "voter").lower()
    gf, vc = contract(factory, FACTORY_ABI), contract(voter, VOTER_ABI)
    t0, t1 = (read(pool, n).lower() for n in ("token0", "token1"))
    sym0, d0 = token(t0)
    sym1, d1 = token(t1)
    reward = read(gauge, "rewardToken").lower()
    reward_sym, reward_dec = token(reward)
    if reward_sym != "AERO":
        raise ValueError("wrong_reward_token")
    pp = contract(PRICE_POOL, POOL_ABI)
    pt0, pt1 = (read(pp, n).lower() for n in ("token0", "token1"))
    ps0, pd0 = token(pt0)
    ps1, pd1 = token(pt1)
    usdc = t0 if sym0 == "USDC" else t1
    if {pt0, pt1} != {reward, usdc} or sorted((ps0, ps1)) != ["AERO", "USDC"]:
        raise ValueError("wrong_price_pair")
    if (pd0, pd1) != ((reward_dec, 6) if pt0 == reward else (6, reward_dec)):
        raise ValueError("wrong_price_units")
    slot = read(pool, "slot0")
    addresses = {POOL, PRICE_POOL, gauge_addr, factory_addr, factory, voter, t0, t1, reward}
    s = {"schema": "lp-evidence-v1.1", "chain_id": 8453, "block": number, "hash": block_hash, "ts": ts,
         "finalized": True, "pool": POOL, "gauge": gauge_addr, "factory": factory_addr, "gauge_factory": factory, "voter": voter,
         "price_pool": PRICE_POOL, "token0": t0, "token1": t1, "reward_token": reward,
         "price_token0": pt0, "price_token1": pt1, "dec0": d0, "dec1": d1, "reward_dec": reward_dec,
         "price_dec0": pd0, "price_dec1": pd1, "symbols": [sym0, sym1], "sqrt": slot[0], "tick": slot[1],
         "spacing": read(pool, "tickSpacing"), "liq": read(pool, "liquidity"), "sliq": read(pool, "stakedLiquidity"),
         "fg0": read(pool, "feeGrowthGlobal0X128"), "fg1": read(pool, "feeGrowthGlobal1X128"),
         "rg": read(pool, "rewardGrowthGlobalX128"), "rate": read(pool, "rewardRate"),
         "reserve": read(pool, "rewardReserve"), "last_updated": read(pool, "lastUpdated"),
         "finish": read(pool, "periodFinish"), "gauge_rate": read(gauge, "rewardRate"),
         "gauge_finish": read(gauge, "periodFinish"), "alive": read(vc, "isAlive", w3.to_checksum_address(gauge_addr)),
         "penalty_bps": read(gf, "penaltyRate"), "min_stake": read(gf, "minStakeTimes", w3.to_checksum_address(POOL)),
         "unstaked_fee": read(pool, "unstakedFee"), "swap_fee": read(pool, "fee"),
         "code_hashes": {a: fingerprint(a) for a in sorted(addresses)}, "aero_usdc": None,
         "logs_complete": False, "logs": [], "errors": []}
    try:
        from decimal import Decimal as D
        s["price_sqrt"] = read(pp, "slot0")[0]
        raw = (D(s["price_sqrt"]) / (1 << 96)) ** 2 * D(10) ** (pd0 - pd1)
        s["aero_usdc"] = str(raw if pt0 == reward else 1 / raw)
    except Exception as exc:
        s["errors"].append("reward_quote:" + type(exc).__name__)
    if previous:
        s.update(from_block=previous["block"], from_hash=previous["hash"])
        if ts - previous["ts"] <= MAX_GAP:
            try:
                topics = {hexval(w3.keccak(text=sig)): name for sig, name in EVENTS.items()}
                monitored = sorted({POOL, gauge_addr, factory_addr, factory, voter})
                raw_logs = w3.eth.get_logs({"fromBlock": previous["block"] + 1, "toBlock": number,
                                           "address": [w3.to_checksum_address(a) for a in monitored]})
                logs = []
                log_blocks = {}
                for e in sorted(raw_logs, key=lambda x: (x["blockNumber"], x["logIndex"])):
                    topic_hex = [hexval(t) for t in e["topics"]]
                    kind = topics.get(topic_hex[0], "unknown") if topic_hex else "unknown"
                    data = bytes(e["data"])
                    row = {"address": e["address"].lower(), "kind": kind, "block": e["blockNumber"],
                           "index": e["logIndex"], "block_hash": hexval(e["blockHash"]),
                           "tx_hash": hexval(e["transactionHash"]), "topics": topic_hex, "data": hexval(data)}
                    if e.get("removed", False):
                        raise ValueError("removed_log")
                    if row["block"] not in log_blocks:
                        log_blocks[row["block"]] = hexval(w3.eth.get_block(row["block"])["hash"])
                    if row["block_hash"] != log_blocks[row["block"]]:
                        raise ValueError("noncanonical_log")
                    if kind == "Swap":
                        a0, a1, sq, liq, tick = w3.codec.decode(
                            ("int256", "int256", "uint160", "uint128", "int24"), data)
                        row.update(amount0=a0, amount1=a1, sqrt=sq, liquidity=liq, tick=tick)
                    elif kind == "Flash":
                        _, _, paid0, paid1 = w3.codec.decode(("uint256",) * 4, data)
                        row.update(paid0=paid0, paid1=paid1)
                    logs.append(row)
                s.update(logs_complete=True, logs=logs)
            except Exception as exc:
                s["errors"].append("event_logs:" + type(exc).__name__)
        else:
            s["errors"].append("observation_gap")
    if hexval(w3.eth.get_block(number)["hash"]) != block_hash:
        raise ValueError("block_changed_during_collection")
    validate(s)
    return s


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--evidence-dir", required=True, type=Path)
    ap.add_argument("--block", type=int, help="Explicit historical block; default finalized")
    args = ap.parse_args()
    directory = safe_directory(args.evidence_dir)
    from web3 import Web3
    w3 = Web3(Web3.HTTPProvider(os.environ.get("BASE_RPC") or "https://mainnet.base.org",
                                request_kwargs={"timeout": 20}))
    files = sorted(directory.glob("block-*.json"))
    previous = json.loads(files[-1].read_text()) if files else None
    try:
        s = collect(w3, previous, args.block if args.block is not None else "finalized")
        immutable_write(directory, "block-%020d.json" % s["block"], s)
        print("PAPER_EVIDENCE_SAVED", s["block"], "errors", len(s["errors"]))
    except Exception as exc:
        immutable_write(directory, "failure-%020d.json" % time.time_ns(),
                        {"schema": "lp-evidence-failure-v1.1", "at": int(time.time()),
                         "type": type(exc).__name__, "previous_block": previous["block"] if previous else None})
        # Do not print RPC URLs, credentials or exception bodies.
        raise SystemExit("PAPER_EVIDENCE_FAILED:" + type(exc).__name__)


if __name__ == "__main__":
    main()
