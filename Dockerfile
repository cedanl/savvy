FROM node:20-alpine
WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server.js ./
COPY public/ ./public/
COPY apps/ ./apps/

RUN addgroup -g 1000 voxpop && adduser -u 1000 -G voxpop -s /bin/sh -D voxpop && \
    mkdir -p /data/recaps && chown -R voxpop:voxpop /app /data
USER voxpop

EXPOSE 8000
CMD ["node", "server.js"]
