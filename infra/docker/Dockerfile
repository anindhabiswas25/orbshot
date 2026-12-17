# syntax=docker/dockerfile:1.7
# One image per service (ORB-ENG-002 §11): api, worker, market-gateway.
#
#   docker build -f infra/docker/Dockerfile --build-arg SERVICE=api -t orbshot-api .
#
# Pinned base and package manager, install from the frozen lockfile, typecheck
# in the build stage, non-root runtime. Services run their TypeScript through
# tsx (the same entry the repo uses); there is no separate compile output.
# No keys, .env or local state are copied (see .dockerignore): secrets are
# mounted at runtime.

ARG NODE_IMAGE=node:24.21.0-bookworm-slim

FROM ${NODE_IMAGE} AS build
ENV PNPM_HOME=/pnpm CI=true
RUN corepack enable && corepack prepare pnpm@11.17.0 --activate
WORKDIR /app
# Manifests first so the dependency layer caches across source changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/sdk/package.json packages/sdk/
COPY packages/contracts/package.json packages/contracts/
COPY packages/cli/package.json packages/cli/
COPY services/api/package.json services/api/
COPY services/worker/package.json services/worker/
COPY services/market-gateway/package.json services/market-gateway/
COPY scripts/package.json scripts/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile
COPY packages packages
COPY services services
COPY migrations migrations
RUN pnpm --filter "./packages/**" --filter "./services/**" -r typecheck
# ORB-LAB-001 §A.4: production images (the default) carry no devnet-lab code,
# flags or identifiers; an ORB_PROFILE=lab env var alone cannot enable it.
ARG ORB_PROFILE=production
COPY infra/docker/prune-production.sh /usr/local/bin/prune-production.sh
RUN case "$ORB_PROFILE" in \
      production) sh /usr/local/bin/prune-production.sh /app ;; \
      lab) echo "lab image: devnet harness only, never deploy as production" ;; \
      *) echo "ORB_PROFILE must be production or lab" && exit 1 ;; \
    esac

FROM ${NODE_IMAGE} AS runtime
ARG SERVICE
RUN test -n "$SERVICE" || (echo "--build-arg SERVICE=api|worker|market-gateway is required" && exit 1)
ARG ORB_PROFILE=production
LABEL org.orbshot.profile=${ORB_PROFILE}
ENV NODE_ENV=production SERVICE=${SERVICE}
WORKDIR /app
COPY --from=build --chown=node:node /app /app
# Writable state (proof archive, generated secrets) lives in a mounted volume.
RUN mkdir -p /app/var/proofs && chown -R node:node /app/var
USER node
WORKDIR /app/services/${SERVICE}
STOPSIGNAL SIGTERM
# The process handles SIGTERM itself (drains loops, closes DB and sockets).
CMD ["sh", "-c", "exec node_modules/.bin/tsx src/main.ts"]
