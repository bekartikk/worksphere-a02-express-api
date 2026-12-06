FROM node:22-alpine AS runner
WORKDIR /app/workers
ENV NODE_ENV=production
RUN addgroup -S worksphere && adduser -S -G worksphere worksphere
COPY --chown=worksphere:worksphere workers/package.json ./package.json
COPY --chown=worksphere:worksphere workers/src ./src
USER worksphere
# Worker runtime consumes jobs only after Redis/BullMQ packages, PostgreSQL 0010 outbox access, and the separately provisioned worksphere_worker role are available.
CMD ["node", "src/index.js"]
