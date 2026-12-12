#!/bin/sh
# Match only one Chromium window on the VNC display. Titles are untrusted data:
# stdin only, never command arguments, patterns, logs or credential authorization.
set -eu
export DISPLAY=:1 LC_ALL=C.UTF-8
normalize() {
  python3 -c 'import sys; print(" ".join(sys.stdin.read().split()))'
}
title=$(normalize)
[ -n "$title" ] || exit 15
match=
count=0
for id in $(xdotool search --class '^chromium$'); do
  name=$(xdotool getwindowname "$id" | normalize) || continue
  [ -n "$name" ] || continue
  count=$((count+1))
  [ "$name" = "$title - Chromium" ] || continue
  [ -z "$match" ] || exit 12
  match=$id
done
[ "$count" -gt 0 ] || exit 10
if [ -z "$match" ]; then
  [ "$count" -eq 1 ] && exit 11
  exit 14
fi
timeout -k 1 3 xdotool windowactivate --sync "$match" || exit 13
xdotool windowraise "$match" || exit 13
[ "$(xdotool getactivewindow)" = "$match" ] || exit 13
[ "$(xdotool getwindowname "$match" | normalize)" = "$title - Chromium" ] || exit 13
