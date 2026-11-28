FROM node:24-slim

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .
RUN mkdir -p /app/data

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DB_PATH=/app/data/passport_local.sqlite \
    NODE_OPTIONS="--max-old-space-size=320"

EXPOSE 3000

CMD ["node", "start.js"]
