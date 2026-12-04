#!/bin/sh
# Starts the collector; on the demo installation also the simulated plant (inside this container only).
set -e
export HISTORIAN_URL="${HISTORIAN_URL:-http://historian:3000}" COLLECTOR_NAME="${COLLECTOR_NAME:-plant-edge}"
export BUFFER_PATH="${BUFFER_PATH:-/data/buffer.sqlite}" COLLECTOR_KEY="${COLLECTOR_KEY:-$HISTORIAN_EDGE_KEY}"
# The app writes the key (and the demo flag) into the shared folder; no secret in this container's settings.
SHARE="${EDGE_SHARE:-/edge-share}"
if [ -z "$COLLECTOR_KEY" ]; then
  i=0; while [ ! -s "$SHARE/edge.json" ] && [ $i -lt 120 ]; do sleep 5; i=$((i+1)); done
  if [ -s "$SHARE/edge.json" ]; then
    COLLECTOR_KEY=$(python -c "import json;print(json.load(open('$SHARE/edge.json'))['key'])")
    [ "$(python -c "import json;print(int(json.load(open('$SHARE/edge.json')).get('demo', False)))")" = "1" ] && HISTORIAN_DEMO=1
    # demo: the product codes the simulated press sends (the app picks them; empty = the simulator's old codes)
    HISTORIAN_SIM_PRODUCTS=$(python -c "import json;print(','.join(json.load(open('$SHARE/edge.json')).get('products') or []))")
    export COLLECTOR_KEY HISTORIAN_DEMO HISTORIAN_SIM_PRODUCTS
  fi
fi
if [ -z "$COLLECTOR_KEY" ]; then echo "no collector key: bundled collector idle"; exec sleep infinity; fi
if [ "$HISTORIAN_DEMO" = "1" ]; then
  python -m sim.serve --demo &
  sleep 5
fi
exec python -m edge.collector
