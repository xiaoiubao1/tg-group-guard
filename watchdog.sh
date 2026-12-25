#!/bin/sh
# 看门狗：进程挂了自动拉起；没填 token 时每分钟检查一次，填了自动启动
cd "$(dirname "$0")"
mkdir -p data logs
echo $$ > data/watchdog.pid
while true; do
  if [ -f data/guard.pid ] && kill -0 "$(cat data/guard.pid)" 2>/dev/null; then
    sleep 10
  else
    ./start.sh
    sleep 60
  fi
done
