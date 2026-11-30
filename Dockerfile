# 树莓派（linux/arm64）与其他平台通用：node:22-slim 官方镜像自带 arm64 变体
FROM node:22-slim

WORKDIR /app

# 先装依赖，利用 Docker 层缓存
COPY package.json package-lock.json ./
RUN npm ci

COPY . .

# 数据库结构以 Drizzle migrations（drizzle/ 目录）为唯一事实源：
# docker-compose 的 migrate 服务在应用启动前执行全部迁移；开发环境可用
# `npm run db:migrate`，首次请求时 ensureSeeded() 也会执行一次作为兜底。
# 不要再手写建表语句，改表只改 src/db/schema.ts 后跑 `npm run db:generate`。
RUN npm run build

ENV NODE_ENV=production
ENV HOSTNAME=0.0.0.0
EXPOSE 3000

CMD ["npm", "start"]
