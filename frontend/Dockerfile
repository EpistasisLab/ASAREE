# Dev-mode image only — runs the Vite dev server, not a production build.
# Source is bind-mounted in by compose.yml for hot reload; this image just
# provides the node_modules (installed at build time, kept out of the mount
# by an anonymous volume in compose.yml so the host's own node_modules,
# if any, doesn't shadow it).
FROM node:22-slim

WORKDIR /app

ARG ASAREE_UID=1000
ARG ASAREE_GID=1000
RUN test "$ASAREE_UID" -gt 0 && test "$ASAREE_GID" -gt 0 \
    && groupmod --gid "$ASAREE_GID" node \
    && usermod --uid "$ASAREE_UID" --gid "$ASAREE_GID" node \
    && chown node:node /app /home/node

USER node:node
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci

EXPOSE 5173

# Keep runtime writes out of retained dependency volumes, which can still be
# owned by a previous image's UID. The runner loader needs no .vite-temp file.
ENV ASAREE_VITE_CACHE_DIR=/tmp/asaree-vite
CMD ["npm", "run", "dev", "--", "--host", "0.0.0.0", "--configLoader", "runner"]
