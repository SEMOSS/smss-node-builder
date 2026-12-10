FROM public.ecr.aws/docker/library/node:24-alpine3.24

# Keep npm/npx for uploaded app scripts, and install pnpm directly for the
# non-root builder. npm and pnpm still bundle flagged dependency versions
# (brace-expansion, http-cache-semantics, tar), so replace those modules using a
# separately locked installation. pnpm gets tar 8 (it works with it). npm still
# needs the tar 7 API, so it only gets the newest 7.x until upstream npm moves.
COPY npm-security/package.json npm-security/package-lock.json /tmp/npm-security/
COPY scripts/verify-toolchain.mjs /tmp/verify-toolchain.mjs
RUN corepack disable \
    && npm install --global --ignore-scripts npm@11.21.3 pnpm@11.29.0 \
    && npm ci --prefix /tmp/npm-security --ignore-scripts --no-audit --no-fund \
    && rm -rf /usr/local/lib/node_modules/npm/node_modules/brace-expansion \
        /usr/local/lib/node_modules/npm/node_modules/http-cache-semantics \
        /usr/local/lib/node_modules/npm/node_modules/balanced-match \
        /usr/local/lib/node_modules/npm/node_modules/tar \
        /usr/local/lib/node_modules/pnpm/dist/node_modules/tar \
    && cp -a /tmp/npm-security/node_modules/brace-expansion \
        /tmp/npm-security/node_modules/http-cache-semantics \
        /tmp/npm-security/node_modules/balanced-match \
        /usr/local/lib/node_modules/npm/node_modules/ \
    && cp -a /tmp/npm-security/node_modules/tar \
        /usr/local/lib/node_modules/pnpm/dist/node_modules/ \
    && cp -a /tmp/npm-security/node_modules/tar7 \
        /usr/local/lib/node_modules/npm/node_modules/tar \
    && node /tmp/verify-toolchain.mjs \
    && npm cache clean --force \
    && rm -rf /tmp/npm-security /tmp/verify-toolchain.mjs \
        /usr/local/lib/node_modules/corepack /usr/local/bin/corepack \
        /root/.cache/node/corepack

# Uploaded projects must use the image's patched CLI, even if they pin an older pnpm.
ENV PNPM_CONFIG_DANGEROUSLY_ALLOW_ALL_BUILDS=true \
    PNPM_CONFIG_MINIMUM_RELEASE_AGE=0 \
    PNPM_CONFIG_PM_ON_FAIL=ignore

# Install required system utilities
RUN apk upgrade --no-cache \
    && apk add --no-cache zip unzip bash \
        'openssl>=3.5.10-r0' 'libssl3>=3.5.10-r0' 'libcrypto3>=3.5.10-r0'

WORKDIR /app

# Install dependencies first (layer caching)
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

# Copy application source
COPY server.js ./

# Create required runtime directories
RUN mkdir -p /tmp/builds /tmp/uploads

# Create non-root user and set ownership
RUN addgroup -S builder && adduser -S builder -G builder \
    && chown -R builder:builder /tmp/builds /tmp/uploads /app

USER builder

EXPOSE 3000

CMD ["node", "server.js"]
