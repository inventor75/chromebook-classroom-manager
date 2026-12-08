# Chromebook Classroom Manager server.
#   docker compose up -d        (see docker-compose.yml and deploy/DOCKER.md)
# Everything the server keeps lives in /data: mount a volume or folder there.
# Two stages: "build" compiles server/src (TypeScript) into server/dist; the final image holds only dist, production
# node_modules, the dashboard (server/public) and the entrypoint. The extension is not in the image; a signed copy
# can be put in /data/extension-dist (see server/src/paths.ts and tools/pack-extension.mjs).
# Debugging: docker compose logs classroom (server log), docker inspect --format '{{.State.Health.Status}}' <container>
# (the HEALTHCHECK below calls /health), docker compose exec classroom sh (a shell inside).

# ---- build: compile the TypeScript server to JavaScript ----
FROM node:24-bookworm-slim AS build
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY server/tsconfig.json server/tsconfig.build.json ./
COPY server/src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

# ---- run: only what the server needs ----
FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=3000
WORKDIR /app/server
COPY --from=build /app/server/node_modules ./node_modules
COPY --from=build /app/server/dist ./dist
COPY server/package.json server/extension-defaults.json ./
COPY server/public ./public
COPY LICENSE /app/LICENSE
COPY deploy/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod 755 /usr/local/bin/docker-entrypoint.sh && mkdir -p /data && chown node:node /data

VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# The entrypoint fixes the ownership of /data (a folder mounted from the host usually belongs to root), then runs
# the server as the unprivileged "node" user.
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "dist/index.js"]
