#!/usr/bin/env bash
# vFootball from GitHub's network address. SportyBet keeps rate-limiting Vercel's shared
# address (bizCode 19411), which blanked the page and broke slip checks; GitHub's address
# is not limited. This reads the card, the games in play and the results that are due,
# and hands them to the app over /api/poll?vfpush=1, proven by GitHub's signed token
# (needs `permissions: id-token: write`). No secret is stored.
set -uo pipefail
SB="https://www.sportybet.com/api/ng/factsCenter"
APP="https://vfootball-screener.vercel.app/api/poll"
UA="Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36"
SPORT="sr%3Asport%3A202120001"; MK="1%2C10%2C60%2C63"
RESULTS=${1:-12}
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT

# keep only the fields the app reads (a full read is over a megabyte)
SLIM='def slim: {gameId,eventId,homeTeamName,awayTeamName,estimateStartTime,matchStatus,setScore,gameScore,playedSeconds,
  sport:{id:.sport.id,category:{name:.sport.category.name,tournament:{name:.sport.category.tournament.name}}},
  markets:[.markets[]?|{id,desc,product,status,specifier,lastOddsChangeTime,outcomes:[.outcomes[]?|{id,desc,odds,isActive,probability}]}]};'
get() { curl -fsS --max-time 25 -H "User-Agent: $UA" -H "Accept: application/json" "$1"; }
tok() { curl -fsS -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=vfs-s24" | jq -r .value; }

: > "$W/cards.ndjson"
for lg in "1:England" "2:Spain" "3:Italy" "4:Germany" "5:France"; do
  id=${lg%%:*}; name=${lg##*:}
  for page in 1 2 3; do
    url="$SB/pcUpcomingEvents?sportId=$SPORT&tournamentId=sv%3Aleague%3A$id&marketId=$MK&option=2&timeline=168&pageSize=100&pageNum=$page"
    ok=0
    for try in 1 2 3; do
      get "$url" > "$W/c.json" 2>"$W/err.txt" && [ "$(jq -r .bizCode "$W/c.json" 2>/dev/null)" = "10000" ] && { ok=1; break; }
      echo "card $name p$page try $try: $(jq -r .bizCode "$W/c.json" 2>/dev/null) $(head -c 80 "$W/err.txt")"; sleep $((try * 4))
    done
    [ "$ok" = 1 ] || break
    jq -c --arg f "$name" "$SLIM"'{fallback:$f,data:{tournaments:[.data.tournaments[]?|{categoryName,name,events:[.events[]?|slim]}]}}' "$W/c.json" >> "$W/cards.ndjson"
    echo "card $name p$page: $(jq '[.data.tournaments[]?.events[]?]|length' "$W/c.json") events"
    [ "$(jq '[.data.tournaments[]?.events[]?]|length' "$W/c.json")" -ge 100 ] || break
    sleep 1.2
  done
  sleep 1.2
done

echo '[]' > "$W/live.json"
if get "$SB/configurableLiveOrPrematchEvents?sportId=$SPORT&tournamentId=sv%3Aleague%3A1&marketId=$MK&pageSize=100&pageNum=1" > "$W/l.json" \
   && [ "$(jq -r .bizCode "$W/l.json")" = "10000" ]; then
  jq -c "$SLIM"'[[.data|..|objects|select(.gameId? and .homeTeamName?)]|unique_by(.eventId)[]|slim]' "$W/l.json" > "$W/live.json" 2>/dev/null || echo '[]' > "$W/live.json"
else echo "live read failed"; fi

# results that are due
tk=$(tok); ids=$(curl -fsS --max-time 30 -H "Authorization: Bearer $tk" "$APP?vfdue=1" | jq -r '.ids[]?' | head -n "$RESULTS")
: > "$W/results.ndjson"
for e in $ids; do
  enc=$(printf %s "$e" | jq -sRr @uri)
  get "$SB/event?eventId=$enc&marketId=1" > "$W/e.json" || continue
  [ "$(jq -r .bizCode "$W/e.json")" = "10000" ] && jq -c "$SLIM"'.data|slim' "$W/e.json" >> "$W/results.ndjson"
  sleep 0.7
done

jq -n -c --slurpfile cards "$W/cards.ndjson" --slurpfile res "$W/results.ndjson" --slurpfile live "$W/live.json" \
  '{cards:$cards,live:$live,results:$res}' > "$W/body.json" || { echo "could not build body"; exit 0; }
echo "push: $(curl -sS --max-time 55 -X POST -H "Authorization: Bearer $(tok)" -H "Content-Type: application/json" --data-binary @"$W/body.json" "$APP?vfpush=1")"
exit 0
