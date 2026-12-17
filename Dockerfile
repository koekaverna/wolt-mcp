# syntax=docker/dockerfile:1
# Remote (HTTP + OAuth) Wolt MCP server. Build:  docker build -t wolt-mcp:local .
# Runs as the unprivileged "node" user; no secrets in the image (key and database live in the /data volume).
# Node 24 has the built-in node:sqlite module the HTTP mode needs (>= 22.13).
ARG NODE_IMAGE=node:24.21.0-alpine

FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && rm -rf dist/test dist/scripts

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

FROM ${NODE_IMAGE}
ENV NODE_ENV=production \
    WOLT_MCP_DATA_DIR=/data \
    WOLT_MCP_PORT=8790
WORKDIR /app
COPY --from=deps --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /src/dist ./dist
COPY --chown=root:root package.json ./
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8790
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.WOLT_MCP_PORT||8790)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/http-main.js"]
