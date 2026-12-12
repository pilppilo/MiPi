# MiPi's cloud browser (MIPI-25, MIPI-118): plain headful Chromium on a virtual display, shown through noVNC (port
# 6080) and driven over the DevTools protocol (relayed on port 9223). No stealth plugins and no automation flags: the
# spike showed a plain browser is accepted where Browser Run was not. Cloudflare Containers run linux/amd64; Wrangler
# and check.yml build for it.
FROM debian:bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    chromium \
    xvfb x11vnc fluxbox xdotool \
    novnc websockify socat procps \
    fonts-noto fonts-noto-color-emoji fonts-noto-cjk \
    ca-certificates tini \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix \
  && useradd --create-home --shell /bin/sh browser

# start.sh relies on websockify's Origin check: fail the build, not the staging boot, if a package drops it.
RUN python3 -c "import websockify.auth_plugins as p; assert hasattr(p, 'ExpectOrigin')"

COPY --chmod=0755 foreground.sh /usr/local/bin/foreground.sh
COPY --chmod=0755 profile-sync.sh /usr/local/bin/profile-sync.sh
COPY --chmod=0755 start.sh /usr/local/bin/start.sh
# Managed policy: no local files and no loopback hosts (the DevTools and noVNC ports live there).
COPY --chmod=0644 policy.json /etc/chromium/policies/managed/mipi.json

USER browser
WORKDIR /home/browser
EXPOSE 6080 9223
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/start.sh"]
