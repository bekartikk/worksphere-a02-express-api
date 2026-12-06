FROM node:22-alpine AS deps
WORKDIR /app/frontend
COPY frontend/package.json ./
COPY frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM node:22-alpine AS builder
WORKDIR /app/frontend
ARG NODE_ENV=production
ARG WORKSPHERE_API_ORIGIN
ENV NODE_ENV=${NODE_ENV}
ENV WORKSPHERE_API_ORIGIN=${WORKSPHERE_API_ORIGIN}
COPY --from=deps /app/frontend/node_modules ./node_modules
COPY frontend/ ./
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app/frontend
ENV NODE_ENV=production
ENV PORT=3000
RUN addgroup -S worksphere && adduser -S -G worksphere worksphere
COPY --from=builder --chown=worksphere:worksphere /app/frontend/package.json ./package.json
COPY --from=builder --chown=worksphere:worksphere /app/frontend/node_modules ./node_modules
COPY --from=builder --chown=worksphere:worksphere /app/frontend/.next ./.next
COPY --from=builder --chown=worksphere:worksphere /app/frontend/next.config.ts ./next.config.ts
USER worksphere
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/ >/dev/null 2>&1 || exit 1
CMD ["npm", "run", "start"]
