# The hub as a container. Built from the project's folder: docker build -f deploy/Dockerfile .
# Nothing is installed: the app has no dependencies. Everything it saves is in /data.
FROM node:24-alpine
ENV NODE_ENV=production EG_HOST=0.0.0.0 EG_PORT=8787 EG_DATA_DIR=/data
WORKDIR /app
COPY . .
RUN mkdir -m 700 /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s CMD ["node", "deploy/health.js"]
CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.js"]
