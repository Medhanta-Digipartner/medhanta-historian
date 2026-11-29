#!/bin/bash
# (Re)start the dev app; PID in data/app.pid (no pkill).
cd "$(dirname "$0")/.." && source scripts/dev.env.sh
[ -f data/app.pid ] && kill "$(cat data/app.pid)" 2>/dev/null && sleep 1
nohup node_modules/.bin/tsx scripts/dev-server.ts > data/app.log 2>&1 &
echo $! > data/app.pid
