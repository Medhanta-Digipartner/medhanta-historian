#!/bin/sh
# Starts the collector; on the demo installation also the simulated plant (inside this container only).
set -e
export HISTORIAN_URL="${HISTORIAN_URL:-http://historian:3000}" COLLECTOR_NAME="${COLLECTOR_NAME:-plant-edge}"
export BUFFER_PATH="${BUFFER_PATH:-/data/buffer.sqlite}" COLLECTOR_KEY="${COLLECTOR_KEY:-$HISTORIAN_EDGE_KEY}"
if [ -z "$COLLECTOR_KEY" ]; then echo "no HISTORIAN_EDGE_KEY: bundled collector idle"; exec sleep infinity; fi
if [ "$HISTORIAN_DEMO" = "1" ]; then
  python -m sim.serve --demo &
  sleep 5
fi
exec python -m edge.collector
