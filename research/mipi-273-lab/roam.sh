#!/bin/sh
# The unmodified upstream runner on MiPi's turn. Linux only. LAB_PI: the pi checkout after `npm ci --ignore-scripts`.
set -e
cd "$LAB_PI/apps/roam"
exec env -u HTTPS_PROXY -u HTTP_PROXY -u https_proxy -u http_proxy CLOUDFLARE_CF_FETCH_ENABLED=false \
  node --conditions=source --disable-warning=ExperimentalWarning bench/compare/compare.ts --base "$1" --head "$2"
