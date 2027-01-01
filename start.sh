#!/bin/bash
# 一键启动（适配 WorkBuddy 云电脑沙箱）
# 架构：cloudreve 只绑 127.0.0.5:52100 → authproxy 双端口 5200/5201 对外
cd "$(dirname "$0")" || exit 1

pgrep -x cloudreve >/dev/null || setsid ./cloudreve >> run.log 2>&1 < /dev/null &
pgrep -f "authprox[y]" >/dev/null || setsid env PORT=5200,5201 node authproxy.js >> proxy.log 2>&1 < /dev/null &

# 等待就绪
for i in $(seq 1 20); do
  code=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:5200/ 2>/dev/null)
  if [ "$code" = "200" ]; then echo "READY: http://127.0.0.1:5200/"; exit 0; fi
  sleep 0.5
done
echo "NOT_READY，请查看 run.log / proxy.log"
