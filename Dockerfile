# syntax=docker/dockerfile:1.7
#
# server.js and package.json exist in this repository ONLY as encrypted
# blobs (vault/*.enc, AES-256-GCM - see VAULT-README.md). Plaintext is
# created for the first time inside the builder stage below, during the
# GitHub Actions / blitz.cloud build:
#
#   builder stage: decrypt vault/*.enc -> npm ci
#     key comes from the BuildKit secret `app_build_key` when the workflow
#     passes the GitHub Actions secret APP_BUILD_KEY (preferred, secret-only
#     mode). With no secret configured, the embedded XOR shares in
#     scripts/vault-embedded-key.cjs are used (obfuscation only, see README).
#     The secret is mounted for one RUN step only; it never lands in an
#     image layer, build-arg, or image history.
#   final stage: copies ONLY the decrypted app files + node_modules.
#     No vault blobs, decryptor, encryptor, or key material are shipped.
#
# The final image still contains the (running) plaintext server.js - that
# is unavoidable for a Node app started without a runtime key. Keep the
# image registry private.

FROM node:22-bookworm-slim AS builder
WORKDIR /build
COPY package-lock.json ./app/
COPY vault ./vault
COPY scripts/vault-crypto.cjs scripts/vault-embedded-key.cjs scripts/decrypt-for-build.cjs ./scripts/
RUN --mount=type=secret,id=app_build_key,required=false \
    node scripts/decrypt-for-build.cjs --out /build/app --secret-file /run/secrets/app_build_key
RUN npm ci --prefix /build/app --omit=dev --no-audit --no-fund \
 && node --check /build/app/server.js

FROM node:22-bookworm-slim
WORKDIR /app
COPY --chown=node:node public ./public
COPY --chown=node:node scripts/memory-guard.js scripts/reality-bridge.js scripts/ensure-deps.js ./scripts/
COPY --from=builder --chown=node:node /build/app/server.js /build/app/package.json /build/app/package-lock.json ./
COPY --from=builder --chown=node:node /build/app/node_modules ./node_modules
COPY --chown=node:node .node-version ./
USER node
ENV NODE_ENV=production PORT=8080 HOST=0.0.0.0
EXPOSE 8080
CMD ["node", "server.js"]
