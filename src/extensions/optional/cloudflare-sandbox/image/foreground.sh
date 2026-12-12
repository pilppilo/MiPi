#!/bin/sh
# A tab can be selected inside a covered Chromium window. Before a Vault fill, find
# its window on the same X display as x11vnc. The page title is untrusted: stdin
# only, never a command, regex, log or credential authorization.
set -eu
export DISPLAY=:1 LC_ALL=C.UTF-8
title=$(cat)
[ -n "$title" ] || exit 1
match=
for id in $(xdotool search --class '^chromium$'); do
  name=$(xdotool getwindowname "$id") || continue
  [ "$name" = "$title - Chromium" ] || continue
  # Two matching windows are ambiguous. Never raise one at random.
  [ -z "$match" ] || exit 1
  match=$id
done
[ -n "$match" ] || exit 1
xdotool windowactivate --sync "$match"
xdotool windowraise "$match"
[ "$(xdotool getactivewindow)" = "$match" ]
[ "$(xdotool getwindowname "$match")" = "$title - Chromium" ]
