FROM oven/bun:1 AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
# tsconfig.json is read at runtime: Bun uses it for decorator metadata (NestJS DI).
COPY package.json tsconfig.json bunfig.toml ./
COPY src ./src
COPY scripts ./scripts
USER bun
EXPOSE 3000
# Bun forwards SIGTERM to the process; Nest's shutdown hooks drain the workers.
CMD ["bun", "src/main.ts"]
