# syntax=docker/dockerfile:1.7
# Henosis in two images, for a company that runs it on its own machines (docs/28_private_cloud.md).
#
#   --target server   the Henosis server: `henosis serve`, listening on 7700, state under /data
#                     or in the Postgres database HENOSIS_DATABASE_URL names
#   --target web      the landing page and the web app as files, behind Caddy, which also
#                     passes /ws and /api/* to the server
#
# deploy/compose.yaml builds both and runs them with a Postgres database.
#
# Building behind a proxy that re-signs TLS: pass the proxy as usual (--build-arg HTTPS_PROXY=...)
# and its certificate authority as a build secret, `--secret id=ca,src=/path/to/ca.pem`. The
# secret is read while packages are fetched and is in no layer of either image.
ARG NODE_IMAGE=node:22-bookworm-slim
ARG CADDY_IMAGE=caddy:2-alpine

FROM ${NODE_IMAGE} AS build
ENV CI=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /src
COPY . .
RUN --mount=type=secret,id=ca,required=false \
    --mount=type=cache,target=/root/.local/share/pnpm/store \
    if [ -s /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi; \
    corepack enable && pnpm install --frozen-lockfile
# The whole product: every package, the web app at /app/, and out/ assembled as the hosted
# deployment has it (scripts/vercel-build.sh).
RUN HENOSIS_BASE=/app/ bash scripts/vercel-build.sh
# What the server needs to run, and nothing the build or the web app needed.
RUN --mount=type=secret,id=ca,required=false \
    --mount=type=cache,target=/root/.local/share/pnpm/store \
    if [ -s /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi; \
    rm -rf node_modules packages/*/node_modules apps/*/node_modules \
    && pnpm install --frozen-lockfile --prod --filter "@henosis/cli..." \
    && find packages -mindepth 2 -maxdepth 2 \( -name src -o -name test -o -name "*.tsbuildinfo" \) -exec rm -rf {} +

FROM ${NODE_IMAGE} AS server
ENV NODE_ENV=production
WORKDIR /srv/henosis
COPY --from=build /src/package.json /src/pnpm-workspace.yaml ./
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/packages ./packages
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 7700
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=4 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:7700/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["node", "packages/cli/dist/main.js"]
CMD ["serve", "--host", "0.0.0.0", "--port", "7700", "--dir", "/data"]

FROM ${CADDY_IMAGE} AS web
COPY --from=build /src/out /srv/www
COPY deploy/Caddyfile /etc/caddy/Caddyfile
EXPOSE 80 443
