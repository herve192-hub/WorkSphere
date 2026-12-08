FROM node:26.14.0-alpine3.24@sha256:0b8e30cad39525bc7475b098af04fae90f37a981945a51bc129288087ec9129f AS base

FROM base AS dependencies
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --no-audit

FROM base AS runtime
WORKDIR /app
# Patch the checksum-pinned base with exact Alpine 3.24 security releases. Fresh
# builds verify these versions against signed indexes; superseded pins need review.
RUN apk add --no-cache \
    busybox=1.37.0-r32 \
    busybox-binsh=1.37.0-r32 \
    ssl_client=1.37.0-r32 \
    libcrypto3=3.5.10-r0 \
    libssl3=3.5.10-r0 \
    musl=1.2.6-r3 \
    musl-utils=1.2.6-r3 \
    zlib=1.4-r0
# npm is needed only to install dependencies, not to run or migrate the API.
# Exclude its dependency tree and command links from the deployed filesystem.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY --from=dependencies --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package*.json ./
COPY --chown=node:node server.js ./server.js
COPY --chown=node:node src ./src
COPY --chown=node:node scripts ./scripts
USER node
EXPOSE 5000
CMD ["node", "server.js"]
