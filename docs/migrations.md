# 数据库迁移（Drizzle Migrations）

数据库结构以 **Drizzle migrations 为唯一事实源**：`src/db/schema.ts` 是模型，
`drizzle/` 目录下的 SQL 迁移是唯一被执行的建表 / 改表途径。不要再手写建表
语句——旧版 `ensureSeeded()` 里手写 DDL 建 19 张表，缺 5 张且 `daily_stats`
缺两列，全新空库第一次答题就可能失败（Issue #1）。

## 改表工作流

```bash
# 1. 只改 src/db/schema.ts
# 2. 生成迁移并检查生成的 SQL（表、列、索引、外键是否符合预期）
npm run db:generate
# 3. 本地空库实测：删测试库重跑全部测试
npm test
# 4. 提交 drizzle/ 下的新迁移 + 快照 + journal
```

- `npm run db:migrate`（即 `drizzle-kit migrate`）按 `drizzle/meta/_journal.json`
  的顺序执行迁移，并在 `drizzle.__drizzle_migrations` 里记录已应用的迁移。
- **不要用 `drizzle-kit push`**：它直接改库结构、不留迁移记录，会让迁移历史
  与真实库结构脱节，只允许在一次性试验库上用。
- `ensureSeeded()`（`src/server/player.ts`）不再包含任何 DDL，它只调用
  `src/db/migrate.ts` 的 `runMigrations()` 执行 drizzle 迁移；首次请求与测试
  靠它兜底，但部署时的正式路径永远是下面的 migrate 步骤。

## 部署：迁移是独立步骤

Docker Compose（`docker-compose.yml`）的启动顺序是
`db（健康）→ migrate（`npx drizzle-kit migrate`，成功退出）→ app`，
app 依赖 `migrate: service_completed_successfully`。非 Docker 部署在
`npm start` 之前先跑一次 `npm run db:migrate`（见 `docs/deploy-raspberry-pi.md`）。

## 已有迁移

| 迁移 | 内容 |
| --- | --- |
| `0000_gorgeous_violations` | 基线：`drizzle-kit generate` 从 `src/db/schema.ts` 生成，覆盖全部 24 张表。唯一手工改动是幂等守卫（建表 / 建索引加 `IF NOT EXISTS`，外键包进 `DO … EXCEPTION WHEN duplicate_object`），不改任何表 / 列 / 约束定义，目的是让同一份迁移能在旧版手写 DDL 建出的存量库上重跑而不报错。重新 `generate`（无 schema 变动时应提示无新迁移）可校验快照与 schema 一致。 |
| `0001_legacy_adopt` | 存量库收敛：`daily_stats` 补 `articles_read` / `reading_seconds` 两列；用户级表补 `user_id` 列（兜底）；补齐复合唯一索引；删掉会挡住多账号的旧单列唯一约束与冗余的旧自动命名外键。全部语句幂等，全新空库上空跑。没有独立快照（无 schema 变动，`0001_snapshot.json` 是 0000 快照的复本，仅改 `id` / `prevId`）。格式差异：复本是 1 空格缩进，`drizzle-kit generate` 生成的是 2 空格缩进；内容经规范 JSON 比较完全相等，功能无影响。 |
| `0002_unique_miek` | Issue #60 高频错词权重与攻克模型：`word_progress` 新增 `weight`（double precision，默认 1）、`spell_streak`、`review_streak`、`conquered` 4 列；附带存量错词权重回填 `w = min(3.0, 1.5^(wrong_count-1))`（s / k / conquered 从 0 / false 开始，`next_review_at` 不动）。 |
| `0003_lame_human_fly` | Issue #10 管理员二次验证改为服务端标志：`sessions` 新增 `admin_verified_until`（timestamp with time zone，可空；NULL = 未验证）。旧版把 `wi_admin_gate` cookie 设为与会话 token 相同的值、客户端可伪造；新版验证状态只存在服务端会话行上，由管理员密码二次确认后写入（有效期 30 分钟），登出删会话行即失效。只加一列，不碰行数据。 |
| `0004_keen_crusher_hogan` | Issue #24 并发唯一约束：`explorations` 每用户一条 active 远征的部分唯一索引、`island_raids` 每用户每天一条的唯一索引。Issue #159 改过本文件：建索引前先删存量重复行（active 远征留 id 最大、怪物潮每 (user, day) 留 id 最大，NULL user_id 行不动），`DROP INDEX` 补 `IF EXISTS`。改已应用的迁移文件是安全的——迁移器只按 journal 的 `when` 跳过已应用迁移，从不比对文件内容 hash；未升到 0004 的旧库升级时跑改后的文件。 |
| `0005_talented_sleepwalker` | Issue #22 随机初始密码 + 首次登录强制改密：`users` 新增 `must_change_password`（boolean，默认 false）。 |
| `0006_misty_bloodscream` | Issue #96 ECDICT 全局词典查询表：新建 `dictionary_entries`（`word_key` 唯一索引，`user_id` 恒为 NULL，全局共享，不进学习词库）；数据由 `scripts/import-ecdict.ts` 一次性导入，见 `docs/dictionary.md`。 |
| `0007_crazy_night_thrasher` | Issue #98 熟悉程度选择：`word_progress` 新增 `known`（boolean，默认 false）；熟悉 = 永久退出全部复习队列（与 #60 的 `conquered` 不同：conquered 是连对 5 次后 21 天再复查一次，known 是直接出局）。 |
| `0008_unknown_micromax` | Issue #25 补齐 7 张表的 `userId` 索引：`explorations` / `players` / `purchases` / `review_logs` / `study_sessions` / `word_progress` / `words` 各加 `user_id` 索引。 |
| `0009_ai_examples` | Issue #137 AI 例句生成（按需生成 + 全局缓存）：新建 `word_examples`（`word_key` 唯一索引，全局共享），见 `docs/ai-examples.md`。 |
| `0010_rare_wrecker` | Issue #115 Word Collector 联动（PC）：新建 `app_tokens`（应用令牌，`token_hash` 唯一）与 `inbox_words`（采集箱），各带 `user_id` 索引。 |
| `0011_talented_cardiac` | Issue #126 书架：新建 `books`（`user_id` 为 NULL = 系统书）/ `chapters`（`paragraphs` jsonb，与 `articles` 同构）/ `book_progress`（每用户每本书一行）/ `book_highlights` / `book_notes`（与文章高亮、笔记同形，键为 book + 章节）。 |
| `0012_flippant_kylun` | Issue #125 用户自导入文章（粘贴/链接/文件）：`articles` 新增 `owner_id` / `source_url` 两列 + `articles_owner_idx` 索引。 |
| `0013_new_abomination` | Issue #128 系统书推荐：`books` 新增 `recommended`（boolean，默认 false，仅系统书可标，书架里置顶）。8 本默认公版书不在迁移里，由 `scripts/seed-default-books.ts` 从 Project Gutenberg 导入，见 `docs/books.md`。 |
| `0014_steady_kabuki` | Issue #128 系统书同名唯一：`books` 新增部分唯一索引 `books_system_title_uidx`（`title`，仅 `user_id IS NULL AND source='system'` 的行），并发重跑种子 / 两人同时推同名书时由索引兜底，冲突按“已在架”处理。 |
| `0015_sessions-index-173` | Issue #173 安全加固收尾：`sessions` 补 `userId` / `expiresAt` 索引（`token` 已是主键，无需再加）。 |
| `0016_amusing_bug` | Issue #174 测试基建 P3：`word_progress` 补 `(user_id, next_review_at)` 复合索引（待复习队列按用户查 + 按 `next_review_at` 过滤排序）。 |
| `0017_must-change-password-173` | Issue #173 N12 存量弱口令一次性强制轮换：`users` 表中 `created_at < '2026-12-03 20:20:57+08'`（#22 修复 PR #89 合并时间）且未置位的账号一次性置 `must_change_password = true`，下次登录强制改密（执行路径复用 #22）。已知偏差：库里无密码变更记录，"未改过密"无法精确识别，#22 前创建、之后已改过强密码的账号也会被置位一次；不加新列、不改登录逻辑。 |

| `0018_quiet_archive` | Issue #129 换一篇归档：新建 `article_delivery_replacements`（被换掉的投递行先归档再删，往期推荐文章区的数据源之一，与保留在 `article_deliveries` 里的往期投递合并展示）。 |
有意保留的旧库差异（不处理，无害，见 0001 头部注释）：

- `daily_stats.id`：旧版建表多出的自增主键列，代码从不读写，保留。
- `word_audio` 的 `(word_key, accent)` 主键：与 schema 的同列唯一索引等价，共存。
- `user_id` 不在迁移里回填：首个注册的管理员账号在注册时接管 `user_id` 为
  NULL 的遗留行（`src/server/auth.ts` `createUserAccount`）。

## 升级存量库：先备份，再迁移

```bash
# 1. 备份（Docker 部署；在宿主机上执行）
docker compose exec db pg_dump -U postgres -d app_db > backup-$(date +%F).sql
# 也可以再备份整个 pgdata 卷：docker run --rm -v word-island_pgdata:/data \
#   -v "$PWD":/backup busybox tar czf /backup/pgdata-$(date +%F).tar.gz /data

# 2. 验证备份能恢复（恢复到一个空库里，只读检查表与行数）
# 3. 升级
git pull
docker compose up -d --build
# 4. 检查：migrate 服务一次成功退出；应用日志无报错；表齐全
docker compose ps
docker compose exec db psql -U postgres -d app_db -c \
  "select count(*) from information_schema.tables where table_schema='public';"
# 应为 34；再查 drizzle.__drizzle_migrations 应有 19 条记录（0000–0018）
```

回滚：停掉 app，`psql -d app_db < backup-*.sql` 恢复（或恢复 pgdata 卷），
再启动旧版本镜像。只恢复备份、不删数据，迁移本身不删任何行。

## 常见失败

- **唯一索引建不上（`could not create unique index`）**：库里已有违反唯一性的
  重行（例如同一 `(user_id, date)` 两条 `daily_stats`）。先备份，再按业务规则
  合并重行后重跑迁移；迁移是幂等的，已应用的部分不会重跑。
- **迁移中断后重跑**：直接重跑 `npm run db:migrate` 或重启 compose 即可；
  0000 / 0001 都是幂等的，`__drizzle_migrations` 会跳过已应用的迁移。
- **`drizzle-kit generate` 提示快照冲突**：不要手工复制快照文件；快照的 `id` /
  `prevId` 必须唯一且成链，改表后只通过 `generate` 生成新快照。
## 旧版探索与守岛归档

先在隔离的 PostgreSQL 16 中恢复数据库备份，核对 `0018` 到 `0019` 的迁移、旧记录和资产。CI 使用两位合成用户演练。上线使用备份的范围和切换窗口由部署负责人确认。

1. 应用 `0019_p0-legacy-game-settlements`，保留现有场次、学习、阅读和资产源表。备份检查包括源库、恢复库和迁移后的对账。
2. 有未归属的旧单人档案时先完成首账号接管。停止旧版应用写入并等待事务结束，执行 `psql "$DATABASE_URL" -f scripts/p0-archive-settle.sql`。脚本按旧场次编号记录一次归档结算。探索题目和事件已发金币留在原余额。进行中的探索按原结算规则补发 0、8 或 25 金币，零作答且已消耗能量茶时退回一份。进行中的守岛补发已记录的波次金币。已结束场次保持原样。
3. 核对逐用户余额变化与 `legacy_game_settlements` 的金币合计相同，库存只增加已记录的退还数量。学习、书屿和历史场次逐字段保持一致。旧聚合计数维持原口径，切换后探索和守岛只读。旧词植可继续在词汇花园查看。
4. 在已归档版本设置 `WORD_ISLAND_GAME_ARCHIVE=true` 再恢复流量。旧 JSON 导入仍恢复学习记录。金币、库存、建筑及旧游戏历史随整库保留，旧备份文件中的资产留待授权核对后恢复。

发布前回滚可保留新增空表并运行上一版本。归档结算提交后，恢复服务须使用支持只读归档的应用版本，防止旧场次再次结算。若需恢复数据库，在隔离库核对归档结算和切换后用户写入，再切换流量。
