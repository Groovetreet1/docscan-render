FROM node:24-bookworm-slim

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src

ENV PORT=10000
ENV NODE_ENV=production

EXPOSE 10000

CMD ["node", "src/index.js"]
