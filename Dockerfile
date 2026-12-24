# syntax=docker/dockerfile:1
# Production image for self-hosting. Guide: SELF_HOSTING.md.
# Vercel doesn't use this file. Keep the Bun version equal to .bun-version.

FROM oven/bun:1.5.0 AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile

FROM oven/bun:1.5.0 AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .

# Public values only: Next.js writes them into the browser code and the security
# headers, so changing one needs a new image. Never add a secret as a build
# argument, it would stay in the image history.
ARG NEXT_PUBLIC_SUPABASE_URL
ARG NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
ARG NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN=
ARG NEXT_PUBLIC_POSTHOG_HOST=
ARG NEXT_PUBLIC_POSTHOG_ANALYTICS_ENABLED=false

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
# Turns on `output: "standalone"` in next.config.ts.
ENV DOCKER_BUILD=true

RUN : "${NEXT_PUBLIC_SUPABASE_URL:?pass it with --build-arg}" \
      "${NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY:?pass it with --build-arg}" \
    && bun run build

FROM oven/bun:1.5.0-slim AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV HOSTNAME=0.0.0.0
ENV PORT=3000

COPY --from=builder /app/public ./public
COPY --from=builder --chown=bun:bun /app/.next/standalone ./
COPY --from=builder --chown=bun:bun /app/.next/static ./.next/static

USER bun
EXPOSE 3000

# Checks that the web server answers, not that Supabase is reachable.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["bun", "-e", "const r = await fetch(`http://127.0.0.1:${process.env.PORT}/login`); process.exit(r.ok ? 0 : 1)"]

CMD ["bun", "server.js"]
