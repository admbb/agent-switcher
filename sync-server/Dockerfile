FROM node:22-alpine

WORKDIR /app

COPY server.mjs /app/server.mjs
COPY entrypoint.sh /app/entrypoint.sh
COPY public /app/public

RUN sed -i 's/\r$//' /app/entrypoint.sh && \
    chmod +x /app/entrypoint.sh && \
    mkdir -p /data && \
    chown -R node:node /app /data

ENV HOST=0.0.0.0 \
    PORT=8787 \
    DATA_DIR=/data \
    MAX_HISTORY=20 \
    MAX_BODY_MB=32

VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/app/entrypoint.sh"]
