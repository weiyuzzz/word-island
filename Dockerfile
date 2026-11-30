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
# 构建期 next build 会 import 到 src/db/index.ts，后者要求 DATABASE_URL 已设置，
# 但构建过程并不实际连库（已验证：用不可达的占位值也能构建通过）。
# 这里只给构建用的占位值，不进镜像环境变量；运行时的 DATABASE_URL 由部署环境
#（docker-compose）提供。
RUN DATABASE_URL=postgresql://postgres:postgres@localhost:5432/word_island npm run build

ENV NODE_ENV=production
ENV HOSTNAME=0.0.0.0
EXPOSE 3000

CMD ["npm", "start"]
