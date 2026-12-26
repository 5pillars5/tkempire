"""Empire signal tracker: reads chosen Telegram channels with the owner's own
account (read-only), alerts the owner, and scores every signal on real gold
prices. Private: everything stays on the server.

  python -m tracker setup    one-time: Telegram login, pick channels, alerts
  python -m tracker run      the service (systemd)
  python -m tracker report   print the scoreboard
  python -m tracker history  every scored trade, per channel
  python -m tracker compare  channels vs Empire rules on gold, same dates
"""
from __future__ import annotations

import asyncio
import getpass
import json
import logging
import os
import sys
import time
import urllib.parse
import urllib.request

from . import empire, messages, prices, store
from .parser import parse
from .scorer import RULES_VERSION, scoreboard, score

log = logging.getLogger("tracker")
BACKFILL_DAYS = 16          # fits inside the 5m price history (about 17 days)
RESCORE_SECONDS = 600
FINAL = {"CLOSED", "NOT_FILLED", "LATE", "NO_DATA", "INVALID_FILL"}
BOARD_HOUR_UTC = 3          # 9 PM Chicago


def _now_ms() -> int:
    return int(time.time() * 1000)


def _config() -> dict:
    cfg = store.read_json("config.json", None)
    if not cfg:
        sys.exit("Not set up yet. Run: empire-signal-tracker setup")
    return cfg


def _client(cfg: dict):
    from telethon import TelegramClient
    return TelegramClient(store.path("telegram"), int(cfg["api_id"]), cfg["api_hash"])


# ---------- alerts ----------
async def _send(client, cfg: dict, text: str) -> None:
    token = cfg.get("bot_token")
    if token:
        data = urllib.parse.urlencode({"chat_id": cfg["owner_id"], "text": text,
                                       "disable_web_page_preview": "true"}).encode()
        url = f"https://api.telegram.org/bot{token}/sendMessage"
        try:
            await asyncio.to_thread(lambda: urllib.request.urlopen(url, data=data, timeout=15).read())
            return
        except Exception as e:  # fall back to Saved Messages
            log.warning("bot send failed (%s); using Saved Messages", type(e).__name__)
    await client.send_message("me", text)


# ---------- setup ----------
def setup() -> None:
    os.makedirs(store.DATA, mode=0o700, exist_ok=True)
    cfg = store.read_json("config.json", {}) or {}
    print("Empire signal tracker setup. Nothing you type here leaves this server.\n")
    if not cfg.get("api_id"):
        print("From my.telegram.org > API development tools:")
        cfg["api_id"] = int(input("  api_id: ").strip())
        cfg["api_hash"] = getpass.getpass("  api_hash (hidden): ").strip()
        store.write_json("config.json", cfg)

    async def go():
        client = _client(cfg)
        await client.start()  # asks for phone number, login code and 2FA password if set
        me = await client.get_me()
        cfg["owner_id"] = me.id
        chans = []
        async for d in client.iter_dialogs():
            if d.is_channel:
                chans.append((d.id, d.name))
        print("\nYour channels:")
        for i, (_, name) in enumerate(chans, 1):
            print(f"  {i:3}. {name}")
        picks = input("\nNumbers of the channels to track (e.g. 3,7): ")
        chosen = []
        for p in picks.replace(" ", "").split(","):
            if p.isdigit() and 1 <= int(p) <= len(chans):
                cid, name = chans[int(p) - 1]
                chosen.append({"id": cid, "name": name})
        if not chosen:
            sys.exit("No channels chosen; run setup again.")
        cfg["channels"] = chosen
        print("\nAlerts: paste your bot token to get alerts from your bot (you must have")
        print("pressed Start in that bot once). Leave empty to use Saved Messages.")
        tok = getpass.getpass("  bot token (hidden, optional): ").strip()
        cfg["bot_token"] = tok or None
        store.write_json("config.json", cfg)
        await _send(client, cfg, "✅ Empire signal tracker connected. Tracking: "
                    + ", ".join(c["name"] for c in chosen))
        await client.disconnect()
        print("\nDone. Tracking: " + ", ".join(c["name"] for c in chosen))
        print("Start it with: systemctl enable --now empire-signal-tracker")

    asyncio.run(go())


# ---------- scoring ----------
def rescore(signals: dict, now_ms: int, fetch=prices.fetch) -> list[tuple[str, dict, str]]:
    """Update results; return [(key, record, event)] for newly final records."""
    # Re-score anything scored under older rules, plus everything not final yet.
    todo = {k: r for k, r in signals.items()
            if r.get("rules") != RULES_VERSION or r.get("result", {}).get("status") not in FINAL}
    if not todo:
        return []
    oldest = min(r["posted_ms"] for r in todo.values())
    start = max(oldest - prices.STEP_MS, now_ms - prices.MAX_CANDLES * prices.STEP_MS)
    candles = fetch(start, now_ms)
    events = []
    for k, r in todo.items():
        was = r.get("result", {}).get("status")
        res = score(r["signal"], r["posted_ms"], candles, prices.STEP_MS, now_ms)
        if res.get("status") == "NO_DATA" and was in FINAL:
            r["rules"] = RULES_VERSION  # too old to re-score; keep the earlier result
            continue
        r["result"], r["rules"] = res, RULES_VERSION
        if was not in FINAL and res.get("status") in ("CLOSED", "NOT_FILLED", "LATE"):
            events.append((k, r, res["status"]))
    return events


def board_rows(signals: dict) -> list[dict]:
    return [{"channel": r["channel"], "result": r.get("result", {})} for r in signals.values()
            if r.get("result", {}).get("status") not in ("NO_DATA", "INVALID_FILL")]


def add(signals: dict, channel: dict, msg_id: int, posted_ms: int, text: str, backfill: bool):
    key = f"{channel['id']}:{msg_id}"
    if key in signals:
        return None
    sig = parse(text or "")
    if not sig:
        return None
    signals[key] = {"channel": channel["name"], "posted_ms": posted_ms, "signal": sig.to_dict(),
                    "text": text[:2000], "backfill": backfill, "result": {"status": "WAITING"}}
    return signals[key]


# ---------- service ----------
async def _run() -> None:
    from telethon import events
    cfg = _config()
    client = _client(cfg)
    await client.connect()
    if not await client.is_user_authorized():
        sys.exit("Telegram login missing or expired. Run: empire-signal-tracker setup")
    await client.get_dialogs()  # refresh the channel cache so ids resolve
    signals = store.load_signals()
    chans = {c["id"]: c for c in cfg["channels"]}
    first_run = not signals

    # Backfill recent history so there is a record right away.
    cutoff = _now_ms() - BACKFILL_DAYS * 86_400_000
    for ch in chans.values():
        n = 0
        async for m in client.iter_messages(ch["id"], limit=1000):
            t = int(m.date.timestamp() * 1000)
            if t < cutoff:
                break
            if add(signals, ch, m.id, t, m.message or "", backfill=True):
                n += 1
        log.info("backfill %s: %d signals", ch["name"], n)
    store.save_signals(signals)

    @client.on(events.NewMessage(chats=list(chans)))
    async def on_new(event):
        ch = chans.get(event.chat_id)
        if not ch:
            return
        rec = add(signals, ch, event.message.id, int(event.message.date.timestamp() * 1000),
                  event.message.message or "", backfill=False)
        if rec:
            store.save_signals(signals)
            await _send(client, cfg, messages.new_signal(ch["name"], rec["signal"]))

    async def loop():
        sent_board = None
        boarded_first = not first_run
        while True:
            try:
                evs = await asyncio.to_thread(rescore, signals, _now_ms())
                for _, rec, kind in evs:
                    if rec.get("backfill"):
                        continue
                    text = (messages.closed(rec["channel"], rec["signal"], rec["result"]) if kind == "CLOSED"
                            else messages.late(rec["channel"], rec["signal"], rec["result"]) if kind == "LATE"
                            else messages.not_filled(rec["channel"], rec["signal"]))
                    await _send(client, cfg, text)
                store.save_signals(signals)
                b = scoreboard(board_rows(signals))
                store.write_json("scoreboard.json", b)
                day = time.strftime("%Y-%m-%d", time.gmtime())
                if not boarded_first or (time.gmtime().tm_hour == BOARD_HOUR_UTC and sent_board != day):
                    await _send(client, cfg, messages.board(b))
                    try:
                        h2h = empire.head_to_head(b, signals, await asyncio.to_thread(empire.fetch))
                        store.write_json("compare.json", h2h)
                        await _send(client, cfg, messages.compare(h2h))
                    except Exception as e:
                        log.warning("head-to-head skipped: %s", e)
                    sent_board, boarded_first = day, True
            except Exception as e:
                log.warning("rescore failed: %s", e)
            await asyncio.sleep(RESCORE_SECONDS)

    asyncio.create_task(loop())
    log.info("listening to %d channels", len(chans))
    await client.run_until_disconnected()


def report() -> None:
    print(messages.board(scoreboard(board_rows(store.load_signals()))))


def history() -> None:
    print(messages.history(store.load_signals()))


def compare() -> None:
    signals = store.load_signals()
    b = scoreboard(board_rows(signals))
    print(messages.compare(empire.head_to_head(b, signals, empire.fetch())))


def main(argv=None) -> None:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    cmd = (argv or sys.argv[1:] or ["run"])[0]
    if cmd == "setup":
        setup()
    elif cmd == "report":
        report()
    elif cmd == "history":
        history()
    elif cmd == "compare":
        compare()
    elif cmd == "run":
        asyncio.run(_run())
    else:
        sys.exit(__doc__)
