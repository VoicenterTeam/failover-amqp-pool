#!/usr/bin/env bash
# bash setup.sh: starts the two throwaway brokers of the #108 stall rig, attached, through
# ci-box's slot.sh (this machine refuses a bare docker run), and checks the main broker's limits.
# Main: nofile 1024, which gives 927 file descriptors and 832 sockets. Backup: normal limits.
# Both set collect_statistics_interval 1000.
# Needs RIG_USER and RIG_PASS (the brokers' default user). Teardown is in the README.
# Env, with defaults: RIG_NETWORK stall107, RIG_MAIN stall107-rabbit, RIG_BACKUP stall107-backup,
# RIG_MAIN_ALIAS vsrig-rabbit, RIG_BACKUP_ALIAS vsrig-backup, RIG_MAIN_MGMT 15693,
# RIG_BACKUP_MGMT 15695, RIG_BROKER_IMAGE rabbitmq:3.12.9-management,
# RIG_SLOT $HOME/ci-box/tests/slot.sh, RIG_LOGS ${TMPDIR:-/tmp}/stall-rig-logs.
set -u
if [ -z "${RIG_USER:-}" ] || [ -z "${RIG_PASS:-}" ]; then
  echo "RIG_USER and RIG_PASS must be set in the environment" >&2
  exit 2
fi
export RIG_USER RIG_PASS
# the broker reads its default user from these; -e NAME below keeps the password off the command line
export RABBITMQ_DEFAULT_USER=$RIG_USER RABBITMQ_DEFAULT_PASS=$RIG_PASS
net=${RIG_NETWORK:-stall107}
main=${RIG_MAIN:-stall107-rabbit} backup=${RIG_BACKUP:-stall107-backup}
main_alias=${RIG_MAIN_ALIAS:-vsrig-rabbit} backup_alias=${RIG_BACKUP_ALIAS:-vsrig-backup}
main_mgmt=${RIG_MAIN_MGMT:-15693} backup_mgmt=${RIG_BACKUP_MGMT:-15695}
image=${RIG_BROKER_IMAGE:-rabbitmq:3.12.9-management}
slot=${RIG_SLOT:-$HOME/ci-box/tests/slot.sh}
logs=${RIG_LOGS:-${TMPDIR:-/tmp}/stall-rig-logs}
[ -f "$slot" ] || { echo "slot.sh not found at $slot (set RIG_SLOT)" >&2; exit 2; }
for c in "$main" "$backup"; do
  if timeout 20 docker inspect "$c" >/dev/null 2>&1; then
    echo "container $c exists; remove it first (see the README, Teardown)" >&2
    exit 2
  fi
done
mkdir -p "$logs"
timeout 20 docker network inspect "$net" >/dev/null 2>&1 || timeout 60 docker network create "$net" >/dev/null || exit 1

# attached: slot.sh stays in the foreground of its own background job, its output in a log
nohup bash "$slot" docker run --name "$main" --hostname "$main" --network "$net" \
  --network-alias "$main_alias" --ulimit nofile=1024:524288 \
  -e RABBITMQ_DEFAULT_USER -e RABBITMQ_DEFAULT_PASS \
  -e RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS="-rabbit collect_statistics_interval 1000" \
  -p "127.0.0.1:$main_mgmt:15672" "$image" > "$logs/$main.log" 2>&1 &
nohup bash "$slot" docker run --name "$backup" --hostname "$backup" --network "$net" \
  --network-alias "$backup_alias" \
  -e RABBITMQ_DEFAULT_USER -e RABBITMQ_DEFAULT_PASS \
  -e RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS="-rabbit collect_statistics_interval 1000" \
  -p "127.0.0.1:$backup_mgmt:15672" "$image" > "$logs/$backup.log" 2>&1 &

for c in "$main" "$backup"; do
  up=0
  for _ in $(seq 120); do
    timeout 20 docker exec "$c" rabbitmq-diagnostics -q ping >/dev/null 2>&1 && { up=1; break; }
    sleep 1
  done
  [ "$up" = 1 ] || { echo "$c did not answer within 120 s; see $logs/$c.log" >&2; exit 1; }
  echo "$c is up"
done

status=$(timeout 60 docker exec "$main" rabbitmq-diagnostics status 2>/dev/null | sed 's/\x1b\[[0-9;]*m//g')
echo "$status" | grep -A3 "File Descriptors" | grep limit
fd=$(echo "$status" | grep -A3 "File Descriptors" | grep -c "limit: 927")
sock=$(echo "$status" | grep -c "limit: 832")
if [ "$fd" -lt 1 ] || [ "$sock" -lt 1 ]; then
  echo "main broker limits are not 927 descriptors and 832 sockets" >&2
  exit 1
fi
echo "limits ok: File Descriptors limit 927, Sockets limit 832"
