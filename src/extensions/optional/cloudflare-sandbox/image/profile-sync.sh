#!/bin/sh
set -eu
umask 077
cd /home/browser
case "$1" in
  restore)
    # Only install after the Worker has authenticated the complete archive.
    cat > /tmp/mipi-incoming.gz
    ;;
  install)
    rm -rf -- incoming
    mkdir incoming
    tar -xzf /tmp/mipi-incoming.gz --no-same-owner --no-same-permissions -C incoming
    rm -f incoming/Singleton* /tmp/mipi-incoming.gz
    mv -T incoming profile
    touch /tmp/mipi-profile-ready
    ;;
  ready)
    rm -rf -- incoming
    rm -f /tmp/mipi-incoming.gz
    touch /tmp/mipi-profile-ready
    ;;
  prepare)
    touch /tmp/mipi-chromium-stop
    # A stop right after start can land before Chromium launched. start.sh checks the stop file before each launch and
    # writes the pid just after, so allow a second for one already under way. With none, there is nothing new to save:
    # exit 3 tells the Worker to keep the existing backup without logging a failure.
    i=0
    while [ ! -f /tmp/mipi-chromium.pid ]; do
      if [ "$i" -ge 10 ]; then exit 3; fi
      sleep 0.1
      i=$((i+1))
    done
    pid=$(cat /tmp/mipi-chromium.pid)
    kill -TERM "$pid" 2>/dev/null || true
    i=0
    while kill -0 "$pid" 2>/dev/null; do
      if [ "$i" -ge 100 ]; then
        kill -KILL "$pid" || true
        exit 1
      fi
      sleep 0.1
      i=$((i+1))
    done
    # Network and storage helpers can outlive the main process while flushing SQLite.
    i=0
    while pgrep -x chromium >/dev/null; do
      if [ "$i" -ge 50 ]; then exit 1; fi
      sleep 0.1
      i=$((i+1))
    done
    test -f profile/Local\ State
    tar -czf /tmp/mipi-out.gz --exclude=Cache --exclude='Code Cache' --exclude=GPUCache \
      --exclude=GrShaderCache --exclude=GraphiteDawnCache --exclude=ShaderCache \
      --exclude='Service Worker/CacheStorage' --exclude='Service Worker/ScriptCache' \
      --exclude=Crashpad --exclude='BrowserMetrics*' --exclude='Singleton*' --exclude='*.tmp' -C profile .
    stat -c %s /tmp/mipi-out.gz
    ;;
  save) cat /tmp/mipi-out.gz ;;
  *) exit 2 ;;
esac
