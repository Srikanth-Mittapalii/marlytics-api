# One image per service: docker build --build-arg SERVICE=identity-service -t marlytics/identity .
FROM node:20-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY libs ./libs
COPY apps ./apps
RUN npm run build && npm prune --omit=dev

FROM node:20-alpine
ARG SERVICE
ENV NODE_ENV=production SERVICE_DIR=${SERVICE} HOST=0.0.0.0
WORKDIR /app
RUN apk add --no-cache tini && addgroup -S app && adduser -S app -G app
COPY --from=build --chown=app:app /app/node_modules ./node_modules
COPY --from=build --chown=app:app /app/dist ./dist
COPY --chown=app:app package.json ./
USER app
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:${PORT:-4000}/health/live || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["sh", "-c", "node dist/apps/${SERVICE_DIR}/src/main.js"]
