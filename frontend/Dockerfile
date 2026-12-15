# Dev-mode image only — runs the Vite dev server, not a production build.
# Source is bind-mounted in by compose.yml for hot reload; this image just
# provides the node_modules (installed at build time, kept out of the mount
# by an anonymous volume in compose.yml so the host's own node_modules,
# if any, doesn't shadow it).
FROM node:22-slim AS development

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends gosu \
    && rm -rf /var/lib/apt/lists/* \
    && chown node:node /app /home/node
COPY scripts/container-entrypoint.sh /usr/local/bin/asaree-entrypoint
RUN chmod 755 /usr/local/bin/asaree-entrypoint

USER node:node
COPY --chown=node:node frontend/package.json frontend/package-lock.json ./
RUN npm ci

EXPOSE 5173

# Keep runtime writes out of retained dependency volumes, which can still be
# owned by a previous image's UID. The runner loader needs no .vite-temp file.
ENV ASAREE_VITE_CACHE_DIR=/tmp/asaree-vite \
    ASAREE_RUNTIME_HOME=/home/node \
    HOME=/home/node
ENTRYPOINT ["asaree-entrypoint"]
CMD ["npm", "run", "dev", "--", "--host", "0.0.0.0", "--configLoader", "runner"]

FROM node:22-slim AS build
WORKDIR /app
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

FROM nginx:alpine AS hosted
COPY frontend/hosted-nginx.conf /etc/nginx/templates/default.conf.template
COPY --from=build /app/dist/ /usr/share/nginx/html/

FROM development AS local
