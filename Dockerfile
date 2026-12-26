# Universal build - works on Docker (BuildKit or legacy), Coolify, Railway,
# CapRover and any other Docker-based host with ZERO operator action.
#
# server.js / package.json at the repo root are auto-bootstrapping stubs:
# `node server.js` decrypts vault/*.enc (AES-256-GCM) in memory and runs
# the real application; npm lifecycle hooks (preinstall/postinstall in the
# stub package.json) verify the vault during `npm ci` below. No secrets,
# no BuildKit secret mounts, no manual steps - the embedded key candidate
# is tried automatically (see VAULT-README.md for the honest threat model
# and the optional APP_BUILD_KEY env override).
#
# The image contains the encrypted blobs + bootstrap stubs, never the
# plaintext application files.

FROM node:22-bookworm-slim
WORKDIR /app
RUN chown node:node /app
COPY --chown=node:node . .
USER node
RUN npm ci --omit=dev --no-audit --no-fund
ENV NODE_ENV=production PORT=8080 HOST=0.0.0.0
EXPOSE 8080
CMD ["node", "server.js"]
