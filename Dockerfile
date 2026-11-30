FROM --platform=$BUILDPLATFORM node:22.23.5-alpine3.24@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS build
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN corepack enable && pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
COPY scripts/prepare-node-ca.cjs ./scripts/prepare-node-ca.cjs
RUN node scripts/prepare-node-ca.cjs /opt/homelab-ca
RUN pnpm run build && pnpm prune --prod

FROM node:22.23.5-alpine3.24@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
ENV NODE_ENV=production \
    DATA_DIR=/data \
    CONFIG_DIR=/config \
    LOG_DIR=/logs
WORKDIR /app
# Pick up Alpine security fixes released after the base image, and drop the package
# managers bundled with the Node image: the app never runs them.
RUN apk upgrade --no-cache \
    && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
       /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* \
    && addgroup -S app && adduser -S -G app app
COPY --from=build --chown=app:app /app/node_modules ./node_modules
COPY --from=build --chown=app:app /app/dist ./dist
COPY --from=build /opt/homelab-ca /opt/homelab-ca
COPY --chown=app:app package.json ./
COPY --chown=app:app public ./public
COPY --chown=app:app config /config
RUN cp /config/credentials.example.json /config/credentials.json \
    && mkdir -p /data /logs \
    && chown app:app /data /logs /config /config/credentials.json
USER app
EXPOSE 3000
VOLUME ["/data", "/config", "/logs"]
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1
CMD ["node", "dist/index.js"]
