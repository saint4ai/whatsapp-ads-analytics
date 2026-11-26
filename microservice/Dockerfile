# Orbita microservice — Fastify + Prisma + tsx runtime.
# Multi-stage build для минимального размера и чистой prod-зависимости.

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci --include=dev

FROM node:22-alpine AS prisma-gen
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npx prisma generate

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
# Отметка выложенного коммита: `make deploy` передаёт --build-arg BUILD_SHA=$(git rev-parse --short HEAD).
# Отдаётся в /health.sha → на вопрос «что сейчас на проде?» отвечает сам сервис, а не память оператора.
# 'unknown' = собрано вручную, мимо make deploy (сигнал: происхождение образа неизвестно).
ARG BUILD_SHA=unknown
ENV BUILD_SHA=$BUILD_SHA
COPY --from=prisma-gen /app/node_modules ./node_modules
COPY package.json package-lock.json tsconfig.json ./
COPY prisma ./prisma
COPY src ./src
COPY public ./public
# Non-root: приложение парсит недоверенный ввод (вебхуки/медиа) → не даём ему root в контейнере (M-2).
# /var/lib/workshop — единственная runtime-запись (landing-link.ts); создаём под node. Порт 3010>1024.
RUN mkdir -p /var/lib/workshop && chown -R node:node /app /var/lib/workshop
USER node
EXPOSE 3010
# Health: микросервис должен отвечать на /health
HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
  CMD wget --quiet --tries=1 --spider http://127.0.0.1:3010/health || exit 1
CMD ["node", "--import", "tsx/esm", "src/server.ts"]
