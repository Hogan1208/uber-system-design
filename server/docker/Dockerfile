# Image for every Node container in distributed mode (api, ingest, loadgen). Build context = server/.
FROM node:22-alpine
WORKDIR /app
COPY docker/package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund --loglevel=error
COPY . ./server
ENV NODE_ENV=production PORT=7070
EXPOSE 7070
CMD ["node", "server/index.js"]
