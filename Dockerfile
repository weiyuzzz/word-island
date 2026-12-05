# 树莓派（linux/arm64）与其他平台通用：node:24-slim 官方镜像自带 arm64 变体
# （与 CI .github/workflows/ci.yml 的 Node 24 统一）
# Issue #29：多阶段构建——依赖安装 / 构建 / 运行分离，最终镜像只含运行
# 所需文件；以非 root 用户（node）运行；带健康检查。
# 注意：docker-compose 的 migrate 服务复用本镜像执行 `npx drizzle-kit migrate`，
# drizzle-kit 是 devDependency，因此运行阶段保留完整 node_modules（不做
# npm prune --omit=dev），否则迁移服务会找不到 drizzle-kit。
# 此外 migrate 还需要 drizzle.config.ts（它 import ./src/db/schema.ts）与
# drizzle/ 下的迁移文件，故运行阶段另行复制这三处（见下方 COPY 段）。

# ---- 阶段 1：依赖 ----
FROM node:24-slim AS deps

WORKDIR /app

# 先装依赖，利用 Docker 层缓存
COPY package.json package-lock.json ./
RUN npm ci

# ---- 阶段 2：构建 ----
FROM node:24-slim AS builder

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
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

# ---- 阶段 3：运行（非 root） ----
FROM node:24-slim AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV HOSTNAME=0.0.0.0

COPY package.json package-lock.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/.next ./.next
COPY --from=builder --chown=node:node /app/public ./public

# Issue #29 M1：migrate 服务用本镜像跑 `npx drizzle-kit migrate`，drizzle-kit
# 启动时加载 drizzle.config.ts（import ./src/db/schema.ts）并读取 drizzle/
# 下的迁移文件；从构建上下文直接复制即可（schema.ts 只有 type-only 的
# @/lib/* import，drizzle-kit 的 TS 加载会直接擦除）。
COPY drizzle.config.ts ./
COPY drizzle ./drizzle
COPY src/db/schema.ts ./src/db/schema.ts

# node:24-slim 自带 node 用户（uid 1000）；以非 root 运行降低容器逃逸风险。
USER node

EXPOSE 3000

# 基础镜像无 curl/wget，用 Node 24 自带的全局 fetch 探活 /api/health：
# 该接口做 select 1，库挂返回 500；探 / 会 307 跳转到登录页，库挂也可能报健康。
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://localhost:3000/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# 直接起 next，避免 npm 作为 PID 1 时信号转发不可靠。
CMD ["npx", "next", "start"]
