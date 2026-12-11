# MIPI-25 Spike (a): plain headful Chromium on a virtual display, shown through noVNC (port 6080).
# No stealth plugins, no automation flags, no remote debugging: the spike checks whether a real browser without
# Browser Run's bot headers is enough. Cloudflare Containers run linux/amd64; Wrangler and check.yml build for it.
FROM debian:bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    chromium \
    xvfb x11vnc fluxbox \
    novnc websockify \
    fonts-noto fonts-noto-color-emoji fonts-noto-cjk \
    ca-certificates tini \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix \
  && useradd --create-home --shell /bin/sh browser

COPY --chmod=0755 start.sh /usr/local/bin/start.sh

USER browser
WORKDIR /home/browser
EXPOSE 6080
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/start.sh"]
