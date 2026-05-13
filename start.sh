#!/usr/bin/env bash
set -e

# Start virtual display so Puppeteer can run headless:false without a monitor
if command -v Xvfb &>/dev/null; then
  Xvfb :99 -screen 0 1920x1080x24 -ac +extension GLX +render -noreset &
  export DISPLAY=:99
  sleep 1
  echo "[start.sh] Xvfb started on DISPLAY=:99"
else
  echo "[start.sh] Xvfb not found — running without virtual display"
fi

exec node server.js
