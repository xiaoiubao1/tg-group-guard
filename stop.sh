#!/bin/sh
cd "$(dirname "$0")"
if [ -f data/guard.pid ] && kill -0 "$(cat data/guard.pid)" 2>/dev/null; then
  kill "$(cat data/guard.pid)"
  echo "stopped pid=$(cat data/guard.pid)"
else
  echo "not running"
fi
rm -f data/guard.pid
