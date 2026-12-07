# The `browser` guest layer: `base` plus Playwright and headless Chromium.
# Built by ../build.sh. A later `desktop` layer can start FROM this one.
ARG BASE_LAYER=sb-guest-base:build
FROM ${BASE_LAYER}

ARG PLAYWRIGHT_VERSION
ARG DEBIAN_FRONTEND=noninteractive
# Browsers land in /root/.cache/ms-playwright, where Playwright looks for
# HOME=/root (the guest agent's HOME).
RUN npm install -g "playwright@${PLAYWRIGHT_VERSION}" \
 && playwright install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /root/.npm

COPY smoke.mjs /opt/sb-browser/smoke.mjs
