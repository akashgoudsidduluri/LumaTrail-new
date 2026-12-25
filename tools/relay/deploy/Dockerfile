# LumaTrail relay — zero-dep Node. Build context = repo root:
#   docker build -f tools/relay/deploy/Dockerfile .
FROM node:24-alpine
WORKDIR /app
COPY tools/relay/server.mjs ./server.mjs
ENV RELAY_MODE=cloud RELAY_BEHIND_TLS_PROXY=1
# RELAY_PAIR_CODE (>=12 chars) must be set as a platform secret.
EXPOSE 8799
USER node
CMD ["node", "server.mjs"]
