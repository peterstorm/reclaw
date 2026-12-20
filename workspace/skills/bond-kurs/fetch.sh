#!/usr/bin/env bash
# Bond-kurs fetcher: current quote + ~35 days of daily closes from Mutuo's public API
# (Nasdaq Copenhagen spot prices, one close per business day ~18:00 UTC).
# Usage: fetch.sh [ISIN]   → prints one JSON summary on stdout, logs a snapshot line.
# History is re-fetched every run, so a missed run never leaves a gap (self-backfilling).
set -euo pipefail
ISIN="${1:-DK0009420143}"
API="https://api.mutuo.dk/market-data/bonds"
DIR="$HOME/.cache/reclaw/bond-kurs"; mkdir -p "$DIR"
FROM=$(date -d '35 days ago' +%F)
TODAY=$(TZ=Europe/Copenhagen date +%F)
LIB="$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")"   # exchange-calendar.jq lives next to this script

quote=$(curl -sf -m 20 "$API/search?isin=$ISIN")
hist=$(curl -sf -m 20 "$API/$ISIN/history?from=$FROM")

# One close per day (last observation wins); weekend rows are carry-forwards → dropped.
daily=$(jq -c '[.priceHistory[]
  | {d: (.fetchedAtUtc | sub("\\.[0-9]+";"") | sub("\\+00:00$";"Z") | fromdateiso8601 | strftime("%Y-%m-%d")), p: .price}]
  | group_by(.d) | map({date: .[0].d, close: (last.p)})
  | map(select((.date + "T00:00:00Z" | fromdateiso8601 | strftime("%u")) as $w | $w != "6" and $w != "7"))' <<<"$hist")

# closeIsToday: the quote is from today (Copenhagen date). exchangeHoliday: the closure's name
# when Nasdaq Copenhagen is shut today, else null — on such a day no new close is expected.
out=$(jq -n -L "$LIB" --argjson q "$quote" --argjson d "$daily" --arg now "$(date -Iseconds)" --arg today "$TODAY" '
  include "exchange-calendar";
  ($d | map(.close)) as $c | ($d | length) as $n
  | {
    fetchedAt: $now, isin: $q.isin, name: "\($q.issuer) \($q.coupon)% \($q.maturityYears)y (matures \($q.maturityDate))",
    price: $q.price, priceKind: $q.priceKind, priceAsOfUtc: $q.priceAsOfUtc, stale: $q.isStale, freshness: $q.freshness,
    today: $today, closeIsToday: (($q.priceAsOfUtc // "")[0:10] == $today), exchangeHoliday: cph_holiday($today),
    days: $n, firstDate: $d[0].date,
    change1d: (if $n>1 then ($c[-1]-$c[-2]) else null end),
    change1w: (if $n>5 then ($c[-1]-$c[-6]) else null end),
    changePeriod: (if $n>1 then ($c[-1]-$c[0]) else null end),
    high: ($d | max_by(.close)), low: ($d | min_by(.close)),
    series: $d
  }')
jq -c '{t: .fetchedAt, price, asOf: .priceAsOfUtc}' <<<"$out" >> "$DIR/$ISIN.snapshots.jsonl"
echo "$out"
