FROM node:26.14.0-bookworm-slim
WORKDIR /app
COPY package.json .
RUN npm install
COPY *.ts .
CMD ["npx", "tsx", "index.ts"]
