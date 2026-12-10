# ThinkAloud production image. Builds of uploaded apps run in sibling Docker
# containers (mount /var/run/docker.sock) or locally with BUILD_MODE=local.
FROM node:22-bookworm
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends git docker.io && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY web/package.json web/
COPY probe/package.json probe/
RUN npm ci
COPY . .
RUN npm run build
ENV NODE_ENV=production DATA_DIR=/data PORT=4000 APP_HOST_PORT=4001
VOLUME /data
EXPOSE 4000 4001
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# Same entry point as deploy/systemd/thinkaloud.service, rather than `npm start`: no npm and no
# shell between Docker and the server, so `docker stop` delivers SIGTERM to it directly.
CMD ["node", "node_modules/tsx/dist/cli.mjs", "server/src/index.ts"]
