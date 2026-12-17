# syntax=docker/dockerfile:1.7
# Player web app (apps/web): a static build pinned to ONE deployment profile
# (VITE_ORB_DEPLOYMENT), served by nginx with the API on the same origin
# (/v2, /v2/stream WebSocket and the shared /v1/auth sign-in are proxied), so
# the browser and the health probe use the same public path.
#
#   docker build -f infra/docker/web.Dockerfile --build-arg VITE_ORB_DEPLOYMENT=mainnet-preview -t orbshot-web .
#
# The bundle carries no keys; the test wallet lives under apps/web/e2e and is
# never part of the build (scripts/web-bundle-scan.sh checks the output).

ARG NODE_IMAGE=node:24.21.0-bookworm-slim
ARG NGINX_IMAGE=nginx:1.29-alpine

FROM ${NODE_IMAGE} AS build
ENV PNPM_HOME=/pnpm CI=true
RUN corepack enable && corepack prepare pnpm@11.17.0 --activate
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/sdk/package.json packages/sdk/
COPY packages/contracts/package.json packages/contracts/
COPY packages/cli/package.json packages/cli/
COPY services/api/package.json services/api/
COPY services/worker/package.json services/worker/
COPY services/market-gateway/package.json services/market-gateway/
COPY scripts/package.json scripts/
COPY apps/web/package.json apps/web/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile
COPY packages packages
COPY apps/web apps/web
ARG VITE_ORB_DEPLOYMENT
RUN test -n "$VITE_ORB_DEPLOYMENT" || (echo "--build-arg VITE_ORB_DEPLOYMENT=devnet-lab|local-combined|mainnet-preview is required" && exit 1)
ENV VITE_ORB_DEPLOYMENT=${VITE_ORB_DEPLOYMENT}
RUN pnpm --filter ./apps/web build && rm -f apps/web/dist/assets/*.map

FROM ${NGINX_IMAGE} AS runtime
ARG VITE_ORB_DEPLOYMENT
LABEL org.orbshot.web.deployment=${VITE_ORB_DEPLOYMENT}
COPY infra/docker/web-nginx.conf /etc/nginx/templates/default.conf.template
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
ENV ORB_API_UPSTREAM=api:8080 ORB_WEB_LISTEN_ADDR=0.0.0.0 ORB_WEB_LISTEN_PORT=8080 NGINX_ENVSUBST_FILTER=ORB_
EXPOSE 8080
