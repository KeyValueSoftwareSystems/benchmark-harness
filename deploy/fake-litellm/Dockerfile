FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json server.ts ./
USER node
CMD ["node", "--experimental-strip-types", "server.ts"]
