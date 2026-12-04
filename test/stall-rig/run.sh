#!/usr/bin/env bash
# bash run.sh <name>: one #108 stall run against the rig that setup.sh started.
# Order: consumer (15 s) -> publisher -> A s normal -> storm -> HOLD s -> main broker restart ->
# E s -> stop. Output goes to $RIG_OUT/<name>, which must not exist yet.
#
# Needs RIG_USER, RIG_PASS and POOL: a folder with node_modules that holds
# @voicenter-team/failover-amqp-pool, amqplib, @opentelemetry/api and @opentelemetry/sdk-metrics.
# Run settings: A normal secs (120), HOLD stall secs (300), E after-restart secs (120),
#   RATE msg/s (50), STORM 1|0 (1), STORM_COUNT (1100),
#   PUB amqplib|pool (amqplib: amqplib-pub.js; pool: pool-pub.js),
#   PUB_BACKUP=1 / CONS_BACKUP=1 (that side gets a backup connection to the backup broker).
# Names, with defaults: RIG_NETWORK stall107, RIG_MAIN stall107-rabbit, RIG_BACKUP stall107-backup,
#   RIG_MAIN_ALIAS vsrig-rabbit, RIG_BACKUP_ALIAS vsrig-backup, RIG_MAIN_MGMT 15693,
#   RIG_BACKUP_MGMT 15695, RIG_PREFIX stall107 (client container names), RIG_NODE_IMAGE node:24.21.0,
#   RIG_SLOT $HOME/ci-box/tests/slot.sh, RIG_OUT ${TMPDIR:-/tmp}/stall-rig-out.
set -u
if [ -z "${RIG_USER:-}" ] || [ -z "${RIG_PASS:-}" ]; then
  echo "RIG_USER and RIG_PASS must be set in the environment" >&2
  exit 2
fi
export RIG_USER RIG_PASS
[ $# -eq 1 ] && [[ $1 =~ ^[A-Za-z0-9._-]+$ ]] || { echo "usage: bash run.sh <name>" >&2; exit 2; }
name=$1
[ -n "${POOL:-}" ] || { echo "POOL must name a folder with node_modules (see the README)" >&2; exit 2; }
[ -f "$POOL/node_modules/@voicenter-team/failover-amqp-pool/package.json" ] \
  || { echo "no @voicenter-team/failover-amqp-pool in $POOL/node_modules" >&2; exit 2; }
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
A=${A:-120} HOLD=${HOLD:-300} E=${E:-120} RATE=${RATE:-50} STORM=${STORM:-1}
STORM_COUNT=${STORM_COUNT:-1100} PUB=${PUB:-amqplib}
net=${RIG_NETWORK:-stall107} prefix=${RIG_PREFIX:-stall107}
main=${RIG_MAIN:-stall107-rabbit} backup=${RIG_BACKUP:-stall107-backup}
main_alias=${RIG_MAIN_ALIAS:-vsrig-rabbit} backup_alias=${RIG_BACKUP_ALIAS:-vsrig-backup}
main_mgmt=${RIG_MAIN_MGMT:-15693} backup_mgmt=${RIG_BACKUP_MGMT:-15695}
nodeimg=${RIG_NODE_IMAGE:-node:24.21.0}
slot=${RIG_SLOT:-$HOME/ci-box/tests/slot.sh}
[ -f "$slot" ] || { echo "slot.sh not found at $slot (set RIG_SLOT)" >&2; exit 2; }
case $PUB in amqplib|pool) ;; *) echo "PUB must be amqplib or pool" >&2; exit 2;; esac
out=${RIG_OUT:-${TMPDIR:-/tmp}/stall-rig-out}/$name
[ -e "$out" ] && { echo "output folder $out exists, not overwriting" >&2; exit 2; }

api=http://127.0.0.1:$main_mgmt/api
# the credentials go to curl through stdin, not the command line; \ and " are escaped for -K
cred_user=${RIG_USER//\\/\\\\}; cred_user=${cred_user//\"/\\\"}
cred_pass=${RIG_PASS//\\/\\\\}; cred_pass=${cred_pass//\"/\\\"}
rcurl() { printf 'user = "%s:%s"\n' "$cred_user" "$cred_pass" | curl -s --fail --max-time 5 -K - "$@"; }
rcurl "$api/whoami" >/dev/null || { echo "main broker management API does not answer" >&2; exit 2; }
mkdir -p "$out" || exit 2
ev() { echo "$(date +%s.%N) $*" | tee -a "$out/events.txt"; }

monpid= napid=
# nap N: a sleep run as a job and waited for, so a TERM or INT to this script runs the trap at once
nap() { sleep "$1" & napid=$!; wait $napid; napid=; }
cleanup() {
  [ -n "$monpid" ] && kill "$monpid" 2>/dev/null
  [ -n "$napid" ] && kill "$napid" 2>/dev/null
  local c
  for c in c p s d; do
    if [ -n "$(timeout 20 docker ps -q --filter "name=^$prefix-$c-$name\$" 2>/dev/null)" ]; then
      timeout 30 docker kill "$prefix-$c-$name" >/dev/null 2>&1
    fi
  done
  local j; j=$(jobs -p); [ -n "$j" ] && kill $j 2>/dev/null
  return 0
}
trap cleanup EXIT
trap 'ev "interrupted"; exit 130' INT
trap 'ev "interrupted"; exit 143' TERM
# running NAME: true when a container of that name is up
running() { [ -n "$(timeout 20 docker ps -q --filter "name=^$1\$" 2>/dev/null)" ]; }
# need_up NAME [FILE]: within 20 s the container runs and FILE (when given) is not empty
need_up() {
  local i
  for i in $(seq 20); do
    if running "$1" && { [ -z "${2:-}" ] || [ -s "$2" ]; }; then return 0; fi
    sleep 1
  done
  ev "$1 is not running (or wrote nothing) 20 s after its start; see $out/*-container.log"
  exit 1
}
# upper bound for every container and the monitor: the sum of the phases and a margin
limit=$((15 + A + 15 + 120 + E))
[ "$STORM" = 1 ] && limit=$((limit + HOLD + 240))

timeout 60 docker exec "$main" rabbitmq-diagnostics status 2>/dev/null | sed 's/\x1b\[[0-9;]*m//g' \
  | grep -A3 "File Descriptors" | grep limit > "$out/limits.txt"
RIG_MGMT_PORT=$main_mgmt timeout -k 10 "$limit" node "$here/mon.js" "$out/mon.txt" & monpid=$!

pkg=$POOL/node_modules
pdesc="$(node -p "require('$pkg/@voicenter-team/failover-amqp-pool/package.json').version") ($POOL)"
pdesc="$pdesc amqplib=$(node -p "require('$pkg/amqplib/package.json').version")"
# every client container: the scripts at /s, the install at /pool, the output at /out
common=(--network "$net" -v "$here:/s:ro" -v "$POOL:/pool:ro" -v "$out:/out"
  -e NODE_PATH=/pool/node_modules -e RIG_USER -e RIG_PASS -e "RIG_HOST=$main_alias")
cb=(); [ "${CONS_BACKUP:-0}" = 1 ] && cb=(-e "RIG_BACKUP_HOST=$backup_alias")
pb=(); [ "${PUB_BACKUP:-0}" = 1 ] && pb=(-e "RIG_BACKUP_HOST=$backup_alias")
me=(-u "$(id -u):$(id -g)")

ev "consumer start pool=$pdesc pub=$PUB cons_backup=${CONS_BACKUP:-0} pub_backup=${PUB_BACKUP:-0}"
timeout -k 10 "$limit" bash "$slot" docker run --rm --name "$prefix-c-$name" "${me[@]}" "${common[@]}" "${cb[@]}" \
  "$nodeimg" node /s/consumer.js /out > "$out/consumer-container.log" 2>&1 &
cpid=$!
nap 15
need_up "$prefix-c-$name" "$out/tick.txt"
ev "publisher start rate=$RATE"
if [ "$PUB" = pool ]; then
  timeout -k 10 "$limit" bash "$slot" docker run --rm --name "$prefix-p-$name" "${me[@]}" "${common[@]}" "${pb[@]}" \
    "$nodeimg" node /s/pool-pub.js "$RATE" /out > "$out/pub-container.log" 2>&1 &
else
  timeout -k 10 "$limit" bash "$slot" docker run --rm --name "$prefix-p-$name" "${me[@]}" "${common[@]}" \
    "$nodeimg" node /s/amqplib-pub.js "$RATE" /out/pub.txt > "$out/pub-container.log" 2>&1 &
fi
ppid=$!
need_up "$prefix-p-$name"
nap "$A"
if [ "$STORM" = 1 ]; then
  ev "storm start $STORM_COUNT connections in 30 s, failed ones retried every 0.5 s"
  timeout -k 10 "$limit" bash "$slot" docker run --rm --name "$prefix-s-$name" "${common[@]}" -e STORM_RETRY=1 \
    "$nodeimg" node /s/storm.js "$STORM_COUNT" 30 120 > "$out/storm.txt" 2>&1 &
  nap "$HOLD"
  timeout 60 docker exec "$main" rabbitmqctl list_queues name consumers messages state > "$out/queues-before-restart.txt" 2>&1
  timeout 60 docker exec "$main" rabbitmqctl list_connections name state channels 2>&1 | grep -v storm | head -20 > "$out/conns-before-restart.txt"
  ev "broker restart"
  timeout 120 docker restart "$main" >/dev/null
  back=0
  for _ in $(seq 120); do rcurl "$api/whoami" >/dev/null 2>&1 && { back=1; break; }; sleep 1; done
  if [ "$back" = 1 ]; then ev "broker management API answers again"
  else ev "broker management API did not answer"; fi
fi
nap "$E"
ev "publisher stop"
timeout 30 docker kill -s TERM "$prefix-p-$name" >/dev/null 2>&1
for _ in $(seq 30); do kill -0 $ppid 2>/dev/null || break; sleep 1; done
if kill -0 $ppid 2>/dev/null; then
  ev "publisher did not exit on SIGTERM, killing"
  timeout 30 docker kill "$prefix-p-$name" >/dev/null 2>&1
fi
wait $ppid 2>/dev/null
nap 15
ev "consumer stop"
timeout 30 docker kill -s TERM "$prefix-c-$name" >/dev/null 2>&1
for _ in $(seq 30); do kill -0 $cpid 2>/dev/null || break; sleep 1; done
if kill -0 $cpid 2>/dev/null; then
  ev "consumer did not exit on SIGTERM, killing"
  timeout 30 docker kill "$prefix-c-$name" >/dev/null 2>&1
fi
wait $cpid 2>/dev/null
kill $monpid 2>/dev/null; monpid=
t0=$(head -1 "$out/events.txt" | cut -d. -f1)
timeout 120 docker logs --since "$t0" "$main" > "$out/broker.log" 2>&1
rcurl "http://127.0.0.1:$backup_mgmt/api/queues/%2F" > "$out/backup-queues.json" 2>/dev/null
if [ "${PUB_BACKUP:-0}" = 1 ]; then
  timeout -k 10 300 bash "$slot" docker run --rm --name "$prefix-d-$name" "${me[@]}" "${common[@]}" \
    -e "RIG_HOST=$backup_alias" "$nodeimg" node /s/drain-backup.js LOCATION_MED01_09.EventHandler_01 \
    /out/backup-ids.txt > "$out/drain.log" 2>&1
fi
ev "done"
