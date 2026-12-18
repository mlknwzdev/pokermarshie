# Component:    PokerMarshie deploy
# File:         Dockerfile   (server: /opt/pokermarshie/Dockerfile)
# Purpose:      Container image for the game service.
# Version:      1.1.0
# Last updated: 2026-12-18
# Author:       Claude (architect)
# Description:  Node.js standard library only: no npm install step, no third-party packages.
#               Runs as the unprivileged `node` user on a read-only root filesystem (see compose).
# Change log:   1.1.0 2026-12-18 (review fix: agent smoke test included in the image) state directory for the AI spend ledger, owned by node (PKG-005a)
#               1.0.0 2026-12-18 first version
FROM node:22-alpine

ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY --chown=root:root src ./src
COPY --chown=root:root public ./public
COPY --chown=root:root package.json ./
COPY --chown=root:root scripts/agent-smoke.js ./scripts/agent-smoke.js

# the only writable path (a named volume in compose); the root filesystem stays read-only
RUN mkdir -p /var/lib/pokermarshie && chown node:node /var/lib/pokermarshie

USER node
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "src/server.js"]
