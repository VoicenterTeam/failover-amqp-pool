# Broker-stall rig

A manual rig for #107 and #108. It starves a RabbitMQ broker of file descriptors with a
connection storm, then restarts it, and records how the pool behaves. It is not run by
`npm test` and is not in the package tarball (`files` in package.json does not list `test/`).

## What it reproduces

The main broker runs with `nofile=1024`, so it has 927 file descriptors and 832 sockets. The
storm opens 1100 connections in 30 s and retries each failed connect every 0.5 s. The broker
runs out of descriptors, its queue processes crash, and the handler queue disappears. A run has
these phases:

1. A consumer starts (15 s later the publisher starts).
2. `A` seconds of normal traffic.
3. The storm, then `HOLD` seconds of stall.
4. A restart of the main broker.
5. `E` seconds after the restart, then the publisher and consumer stop.

The consumer is `consumer.js`: one pool connection with two channels shaped like the event
handler's. The publisher is either `amqplib-pub.js` (plain amqplib with confirms) or
`pool-pub.js` (the pool, with confirms).

## Needs

- Docker, and `$HOME/ci-box/tests/slot.sh` (set `RIG_SLOT` for another path).
  Every container goes through it.
- `curl`, `timeout` and Node 18 or newer on the host (`mon.js` uses `fetch` and
  `AbortSignal.timeout`).
- Credentials for the throwaway brokers, from the environment only. Pick your own values:

      export RIG_USER=<broker user>
      export RIG_PASS=<broker password>

  Every script except `analyze.js` exits with a message if either is missing.

## Set up the brokers

    bash test/stall-rig/setup.sh

It creates the network `stall107`, then starts the main broker (`stall107-rabbit`, alias
`vsrig-rabbit`, management on 127.0.0.1:15693, nofile 1024) and the backup broker
(`stall107-backup`, alias `vsrig-backup`, management on 127.0.0.1:15695). Each runs attached in
a background job, with its log in `${TMPDIR:-/tmp}/stall-rig-logs`. The script waits for both,
then checks that the main broker reports "limit: 927" for file descriptors and "limit: 832"
for sockets, and exits non-zero if not.

Names, ports, the image and the log folder are env variables with defaults. They are listed at
the top of `setup.sh`.

## Point POOL at a pool version

`POOL` is a folder with a `node_modules` that holds the pool and what the scripts need:

    mkdir -p $HOME/pools/master && cd $HOME/pools/master
    npm init -y >/dev/null
    npm install @voicenter-team/failover-amqp-pool@4.2.0 \
      @opentelemetry/api @opentelemetry/sdk-metrics

To test a branch, install it from a packed tarball or a git URL instead of a version. The
`amqplib` that the pool pulls in is the one the scripts use. `run.sh` mounts the folder read-only
at `/pool` and prints the pool and `amqplib` versions in `events.txt`.

## Runs

Run from the top of the repository. Each name is a new folder under `$RIG_OUT` (default
`${TMPDIR:-/tmp}/stall-rig-out`); `run.sh` refuses to reuse one. The defaults are `A=120`,
`HOLD=300`, `E=120`, `RATE=50`, `STORM_COUNT=1100`. One run takes about 15 minutes.

    export POOL=$HOME/pools/master

    # r1 baseline: consumer only, plain amqplib publisher
    bash test/stall-rig/run.sh r1

    # r2: the consumer has a backup configured
    CONS_BACKUP=1 bash test/stall-rig/run.sh r2

    # r3: pool publisher with a backup. E=300 shows the final return to main.
    PUB=pool PUB_BACKUP=1 E=300 bash test/stall-rig/run.sh r3

    # r4: pool publisher and consumer, no backup
    PUB=pool bash test/stall-rig/run.sh r4

    # a quiet baseline, no storm and no restart
    STORM=0 A=120 E=30 bash test/stall-rig/run.sh r0

Set `RIG_OUT` to put the output elsewhere. Run only one at a time: they share the brokers and
the queue names.

## Output files

Each run folder holds:

- `events.txt`: epoch time and a label for each phase mark, and the pool version. If the main
  broker's management API does not answer within 120 s of the restart, the mark is "broker
  management API did not answer" and `analyze.js` has no "broker back" time. A run that is
  interrupted or fails to start a container ends with an "interrupted" or an error mark.
- `limits.txt`: the main broker's descriptor and socket limits at the start.
- `mon.txt`: once a second, from the management API, the connection count and for each
  handler queue `messages,ack,deliver,redeliver,consumers,publish,state`.
- `events.jsonl`: every pool event the consumer saw, with epoch time `t`.
- `tick.txt`: once a second `t consumed unique dups chan_alive chan_down conn_alive conn_down
  reconnects conn_errors cached`. A `FINAL` line is written at stop.
- `consumed-ids.txt`: every unique `messageId` the consumer received.
- `pub.txt` (amqplib publisher): once a second `epoch seq sent confirmed nacked returned errors
  state`, and a `FINAL` line.
- `pub-events.jsonl`, `pub-tick.txt` (pool publisher): the pool's events, and once a second
  `t seq published dropped cached unconfirmed_at_stop side`. `side` is `main` or `backup`.
  `seq` is the count of distinct messages. `published` counts every publish, resends included,
  so it can be higher (one run: 36685 published against seq 36625).
- `storm.txt`: the storm's progress and its final counts.
- `queues-before-restart.txt`, `conns-before-restart.txt`: the broker's own view just before
  the restart.
- `broker.log`: the main broker's log from the start of the run.
- `backup-queues.json`: the backup broker's queues from the management API at the end.
- `backup-ids.txt`, `drain.log` (`PUB_BACKUP=1`): the `messageId` of every message taken off the
  backup queue after the run.
- `consumer-container.log`, `pub-container.log`: what the containers printed.

## Read the analysis

    node test/stall-rig/analyze.js $RIG_OUT/r1

It prints JSON. Times are seconds after the storm started. The fields that matter:

- `limits`: must show 927 and 832.
- `published` and `consumer`: what the amqplib publisher sent and had confirmed, and what the
  consumer got. `confirmed_minus_unique_consumed` is the loss of confirmed messages; with a
  pool publisher it is not meaningful, count against `backup-ids.txt` instead.
- `broker_log`: counts of the broker's failure lines. Large `out_of_file_descriptors` and some
  `prequeue_crash` and `max_restart_intensity` mean the stall happened.
- `last_consume_before_restart_s`, `first_error_event_s`: when the consumer stopped getting
  messages and when the pool first reported an error.
- `channel_create_failed`: the pool's channel re-create attempts during the stall, with gaps.
- `connection_close_events_during_stall`: how many times the pool closed a connection. The
  pool should not disconnect.
- `metrics_during_stall`: ranges of the alive and down gauges.
- `connect_attempts_after_restart`, `connect_gaps_s`, `connected_s_after_broker_back`,
  `first_consume_s_after_broker_back`: recovery after the restart.
- `pool_events_during_stall`, `pool_events_after_restart`: pool events grouped by kind, with the
  seconds they happened.

For a pool publisher the failover and return times are in `pub-events.jsonl`: alerts with
type `publisher failover` and `publisher return`.

## Teardown

The brokers stay up until you remove them:

    docker rm -f stall107-rabbit stall107-backup
    docker network rm stall107

Use the names you set in `RIG_MAIN`, `RIG_BACKUP` and `RIG_NETWORK` if you changed them.
