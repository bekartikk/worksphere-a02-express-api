FROM node:22-alpine AS deps
WORKDIR /app/backend
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-alpine AS runner
WORKDIR /app/backend
ENV NODE_ENV=production
RUN addgroup -S worksphere && adduser -S -G worksphere worksphere
COPY --from=deps --chown=worksphere:worksphere /app/backend/node_modules ./node_modules
COPY --chown=worksphere:worksphere backend/package.json ./package.json
COPY --chown=worksphere:worksphere backend/src ./src
USER worksphere
EXPOSE 4000 4100
# Compose uses readiness endpoints to gate dependents; the image has no backend health probe because the auth child may not be enabled.
# Start via launcher: `node src/launch-service.js business` or `node src/launch-service.js auth`
CMD ["node", "src/launch-service.js", "business"]
