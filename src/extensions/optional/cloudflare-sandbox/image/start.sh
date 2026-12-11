#!/bin/sh
# MIPI-25 Spike (a): a virtual display, a window manager, Chromium, and noVNC on port 6080.
# SCREEN is WIDTHxHEIGHT (set by the Durable Object: desktop or phone size).
set -eu

export DISPLAY=:1
SCREEN="${SCREEN:-1280x800}"

Xvfb :1 -screen 0 "${SCREEN}x24" -nolisten tcp &
i=0
while [ ! -e /tmp/.X11-unix/X1 ] && [ "$i" -lt 100 ]; do
  sleep 0.1
  i=$((i + 1))
done

fluxbox >/dev/null 2>&1 &

# VNC only on localhost: the one way in is websockify below, which the Durable Object reaches through its port.
x11vnc -display :1 -localhost -nopw -forever -shared -quiet -rfbport 5900 >/dev/null 2>&1 &

# Chromium comes back if it is closed. --no-sandbox: the container is the sandbox, and Chromium's own needs user
# namespaces the platform may not give it (recorded as a spike question). Nothing else is changed from a normal start.
(
  while true; do
    chromium \
      --no-sandbox \
      --disable-dev-shm-usage \
      --no-first-run \
      --no-default-browser-check \
      --user-data-dir="$HOME/profile" \
      --window-position=0,0 \
      --window-size="$(echo "$SCREEN" | tr x ,)" \
      about:blank >/dev/null 2>&1 || true
    sleep 1
  done
) &

exec websockify --web /usr/share/novnc 0.0.0.0:6080 localhost:5900
