# AGENTS.md

Word Island：背单词冒险游戏。Next.js 16 App Router + React 19 +
PostgreSQL（Drizzle ORM）+ Tailwind 4。功能与目录结构见 README.md，
本文件只放 Agent 干活需要的地图和硬规则。

## 文档地图（改对应功能前先读）

- `docs/deploy-raspberry-pi.md`：树莓派部署、TRUST_PROXY 限流信任设置
- `docs/backup.md`：生产库备份（`scripts/backup.sh`）
- `docs/migrations.md`：Drizzle 迁移历史与存量库收敛说明
- `docs/books.md`：词书导入与恢复
- `docs/dictionary.md`：词典与发音缓存
- `docs/ai-examples.md`：AI 例句 / 长难句解析配置

## 常用命令

- `npm run dev` / `npm run build` / `npm start`
- `npm run typecheck`、`npm run lint`
- `npx vitest run src/lib src/components`：纯逻辑单测（CI 同款）
- `npx vitest run src/server/__tests__`：集成测试，连独立 `<库名>_test` 库
- `npm run db:generate`：改完 `src/db/schema.ts` 后生成迁移
- `npm run db:migrate`：执行迁移（建表 / 改表唯一途径）

## 硬规则

- 改表结构只能走 Drizzle 迁移：改 schema → db:generate → db:migrate，
  不手写 DDL 绕过迁移，不删改已发布的迁移文件。
- 服务端是唯一事实源：答题判定、奖励、SRS、解锁条件都在
  `src/server/` 二次校验，客户端呈现层（场景 / 简洁 / 极速、立体 / 平面）
  只负责画，不复制判定逻辑。
- 每个账号数据完全独立：新增用户级表必须带 `user_id`，
  查询必须按当前用户过滤。
- 全站无 cron：每日类逻辑（推送、签到、保卫战）用「请求时按日期
  惰性生成」，不要引入定时任务。
- 可选能力缺配置时自动隐藏：AI（`AI_API_KEY` / `AI_BASE_URL`）、
  Guardian（`GUARDIAN_API_KEY`）未配置时功能降级而不是报错。
- 文档与代码同 PR 更新：改命令、目录、环境变量、表数量时，
  同步改 README / docs，不留「以后补文档」的尾巴。
- 过程文件（计划、诊断、复盘）不进仓库，进 Issue。
