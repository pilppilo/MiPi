#!/bin/sh
# MiPi's cloud browser (MIPI-25, MIPI-118): a virtual display, a window manager, Chromium, noVNC on port 6080, and the
# DevTools protocol relayed on port 9223.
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
if [ ! -e /tmp/.X11-unix/X1 ]; then
  echo "sandbox: the virtual display did not start within 10 seconds" >&2
  exit 1
fi
echo "sandbox: display ${SCREEN} ready" >&2

# Output stays attached so startup errors reach the Container logs.
fluxbox &

# VNC only on localhost: the one way in is websockify below, which the Durable Object reaches through its port.
x11vnc -display :1 -localhost -nopw -forever -shared -quiet -rfbport 5900 &

# The DevTools protocol (MIPI-118). Chromium listens on loopback only; socat relays it on 9223 for the Durable Object,
# which reaches the container through its port. A page can't drive it: Chromium refuses a DevTools WebSocket that
# carries an Origin (no --remote-allow-origins), and only loopback and IP Host headers on its HTTP endpoints; the
# managed policy blocks loopback hosts for navigation. No --enable-automation, so navigator.webdriver stays false.
socat TCP-LISTEN:9223,fork,reuseaddr TCP:127.0.0.1:9222 &

# Chromium comes back if it is closed. --no-sandbox: the container is the sandbox, and Chromium's own needs user
# namespaces the platform may not give it (recorded as a spike question).
(
  if [ "${WAIT_FOR_PROFILE:-0}" = 1 ]; then
    i=0
    while [ ! -e /tmp/mipi-profile-ready ]; do
      if [ "$i" -ge 600 ]; then
        echo "sandbox: profile startup timed out" >&2
        # In a POSIX subshell $$ still names the parent, now websockify under tini.
        kill -TERM "$$"
        exit 1
      fi
      sleep 0.1
      i=$((i+1))
    done
  fi
  while [ ! -e /tmp/mipi-chromium-stop ]; do
    chromium \
      --no-sandbox \
      --disable-dev-shm-usage \
      --no-first-run \
      --no-default-browser-check \
      --remote-debugging-port=9222 \
      --user-data-dir="$HOME/profile" \
      --window-position=0,0 \
      --window-size="$(echo "$SCREEN" | tr x ,)" \
      about:blank &
    pid=$!
    echo "$pid" > /tmp/mipi-chromium.pid.tmp && mv /tmp/mipi-chromium.pid.tmp /tmp/mipi-chromium.pid
    wait "$pid" || echo "sandbox: chromium exited with $?" >&2
    sleep 1
  done
) &

# The Live View's WebSocket must carry the Origin only the Durable Object sends (VIEW_ORIGIN in sandbox-do.ts): a page in
# the browser could otherwise reach this port through 127.0.0.2 or the container's address and drive the desktop. The
# static noVNC files need no check.
exec websockify \
  --auth-plugin websockify.auth_plugins.ExpectOrigin \
  --auth-source "https://mipi-sandbox.invalid" \
  --web /usr/share/novnc 0.0.0.0:6080 127.0.0.1:5900
