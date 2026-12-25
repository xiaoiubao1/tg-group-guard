#!/bin/sh
# 启动（nohup 后台，日志 logs/guard.log，pid data/guard.pid）
cd "$(dirname "$0")"
[ -d /root/node/bin ] && export PATH="/root/node/bin:$PATH"
mkdir -p data logs
if [ -f data/guard.pid ] && kill -0 "$(cat data/guard.pid)" 2>/dev/null; then
  echo "already running pid=$(cat data/guard.pid)"
  exit 0
fi
if [ ! -f .env ] || ! grep -q '^BOT_TOKEN=.\+' .env; then
  echo "no BOT_TOKEN in .env, not starting"
  exit 2
fi
nohup node src/main.js >> logs/guard.log 2>&1 &
echo $! > data/guard.pid
echo "started pid=$! log=logs/guard.log"
