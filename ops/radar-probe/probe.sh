#!/usr/bin/env bash
# Read-only contract probe for public Polymarket APIs. Saves trimmed samples as a build artifact.
set -u
mkdir -p out
get(){ curl -sS -m 25 -A "tk-radar-probe" "$2" -o "out/$1.json" -w "$1 %{http_code} %{size_download}\n" || echo "$1 FAIL"; }
D=https://data-api.polymarket.com; G=https://gamma-api.polymarket.com; C=https://clob.polymarket.com
get openapi "$D/v2/openapi.json"
get trades_global "$D/v2/trades?limit=5"
get gamma_tags "$G/tags?limit=300"
get gamma_events "$G/events?closed=false&active=true&order=volume24hr&ascending=false&limit=4"
get gamma_markets "$G/markets?closed=false&active=true&order=volume24hr&ascending=false&limit=3"
get gamma_events_fed "$G/events?closed=false&tag_slug=fed&limit=3"
get gamma_events_econ "$G/events?closed=false&tag_slug=economy&order=volume24hr&ascending=false&limit=3"
W=$(node -e "try{const d=require('./out/trades_global.json');console.log((d.data||d)[0].proxy_wallet||(d.data||d)[0].proxyWallet)}catch{console.log('')}")
CID=$(node -e "try{const d=require('./out/trades_global.json');console.log((d.data||d)[0].condition_id||(d.data||d)[0].conditionId)}catch{console.log('')}")
TOK=$(node -e "try{const d=require('./out/trades_global.json');console.log((d.data||d)[0].token_id||(d.data||d)[0].asset)}catch{console.log('')}")
get activity "$D/v2/activity?user=$W&limit=3"
get user_stats "$D/v2/user-stats?user=$W"
get positions "$D/v2/positions?user=$W&limit=2"
get trades_market "$D/v2/trades?condition=$CID&limit=3"
get holders "$D/v2/holders?condition=$CID&limit=3"
get prices_history "$D/v2/prices-history?token_id=$TOK&interval=1d"
get clob_history "$C/prices-history?market=$TOK&interval=1d&fidelity=60"
get v1_trades_filter "$D/trades?limit=3&filterType=CASH&filterAmount=10000&takerOnly=true"
get leaderboard "$D/v2/leaderboard?time_period=month&limit=3"
# trim big files so the artifact stays readable
for f in out/*.json; do case "$f" in out/gamma_tags.json|out/gamma_events.json) continue;; esac; n=$(wc -c <"$f"); [ "$f" = out/openapi.json ] && continue; [ "$n" -gt 60000 ] && head -c 60000 "$f" > "$f.t" && mv "$f.t" "$f"; done
node ops/radar-probe/summarize.js
