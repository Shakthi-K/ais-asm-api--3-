FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY openapi.json station_config.json ./

# Settings (incl. the TX lock) are saved here, so mount a volume on /data to keep them.
ENV CONFIG_FILE=/data/station_config.json \
    HOST=0.0.0.0 \
    PORT=3000
RUN mkdir -p /data && chown -R node:node /data /app
VOLUME /data

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1

# Seed the settings file from the bundled one on first run only.
CMD ["sh", "-c", "[ -f \"$CONFIG_FILE\" ] || cp station_config.json \"$CONFIG_FILE\"; exec node src/server.js"]
