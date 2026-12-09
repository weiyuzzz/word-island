# 书架 · 系统书与管理员推书（Issue #128）

## 系统书 vs 用户书

`books.user_id` 为 `NULL` 的是**系统书**，所有用户可见可读；有 `user_id` 的是
用户自己导入的书，只归本人。系统书只能由管理员经后台推书或种子脚本写入，
普通用户的导入入口（`createBook`）永远写在自己名下，不会冒充系统书。
`books.source` 为 `system` 的行即系统书。

## 默认内置 8 本公版书

书单由 Zephyr 2026-12-06 定稿，全部出自 Project Gutenberg（公版，无版权问题）：

| 书名 | 作者 | Gutenberg 编号 |
| --- | --- | --- |
| Alice's Adventures in Wonderland | Lewis Carroll | 11 |
| The Adventures of Sherlock Holmes | Arthur Conan Doyle | 1661 |
| Pride and Prejudice | Jane Austen | 1342 |
| Frankenstein | Mary Wollstonecraft Shelley | 84 |
| The Time Machine | H. G. Wells | 35 |
| Jane Eyre | Charlotte Brontë | 1260 |
| Dracula | Bram Stoker | 345 |
| The Great Gatsby | F. Scott Fitzgerald | 64317 |

种子脚本 `scripts/seed-default-books.ts`（`npm run seed:books`）从
`https://www.gutenberg.org/cache/epub/{id}/pg{id}.txt` 下载全文，洗掉 Gutenberg
页眉页脚（`*** START/END OF THE PROJECT GUTENBERG EBOOK ***`），用现有
`splitTxtToChapters` 切章后以系统书写入。**全文不进仓库、不进 migration**。

```bash
# 先确保数据库已迁移到 0014（含 books_system_title_uidx 唯一索引），然后：
npm run seed:books                 # 全部 8 本
npm run seed:books -- --dry-run    # 只看结果不写库
npm run seed:books -- --only 11,1342   # 只补某几本（Gutenberg 编号）
npm run seed:books -- --from-dir ./gutenberg-cache  # 离线：读本地 pg{id}.txt
```

**幂等**：同名系统书已存在时跳过不重复写，重跑只补缺失的书（同名 = 标题精确一致，
区分大小写）。单本失败不中断其余书，最后汇总退出码为 1。每本一个事务写入，中途失败整体回滚、不留残书；
并发重跑由部分唯一索引 `books_system_title_uidx` 兜底（冲突按“已在架”处理）。

章节切分说明：有可识别章节标题的书（Alice、Pride and Prejudice、Jane Eyre、
Frankenstein）按真实章节切，超长章再按约 3000 字续切（`CHAPTER I.（续 2）`）；
无安全可识别标题的书（Holmes 的故事名标题、Time Machine 的裸罗马数字、
Dracula 的日记日期、Gatsby 无标题行）按长度切章，段落永不拆散、不断句、
不丢内容。2026-12-08 实测：8 本共 1352 章、762435 词。

## 管理员推书

管理后台（`/admin`）的「推书」卡片（`src/components/reading/book-admin.tsx`）：
粘贴 TXT 或上传 `.txt` / `.epub`，填书名作者，可勾选「推荐」，提交后即为系统书，
进所有用户的书架。系统书列表里可切换推荐、也可下架（复用 `deleteBookAction`，
管理员可删系统书）。

- 权限：推书、标推荐、下架均为管理员专属（`requireAdminGate` 二次验证），
  普通用户调接口会报「需要管理员权限」；私有书（有 `user_id`）不可标推荐。
- **推荐**（`books.recommended`，migration 0013）：仅系统书可标；书架
  （`listBooks`）推荐书排在前面，旁边显示「推荐」标识。

## 用户自导入英文书（Issue #127）

书架「上架新书」：上传 `.txt` / `.epub` 文件，一次最多 3 本，单本文件 ≤50MB；
或粘贴 TXT 全文（单本，走 `createBookAction`）。EPUB 按原书 spine 章节结构
切章，TXT 按标题切章、无标题按长度切章（约 3000 字/章），不断句、不丢内容。
导入的书只归本人，仅本人可见，不进入公共库、不可分享。

- 传输：50MB 文件走 `POST /api/books/import`（multipart/form-data），不用
  Server Action（base64 后约 67MB 字符，bodySizeLimit 15mb 装不下）。路由与
  `/api/reading-progress` 同口径鉴权：middleware 要求 `wi_session` cookie，
  路由内再用 `currentUserId()` 查库校验 + Origin 校验。
- 服务端（`src/server/books.ts` 的 `importMyBooks` / `importOneBookFile`）：整批只
  验文件数（1–3 本）；扩展名与体积逐本验，不合格只记入本本的 `results`，
  不拖垮整批好文件。路由逐本读入 → 导入 → 释放，不一次性持有全部 Buffer。
  每本独立事务，一本失败不影响其它本，逐本返回结果。章节按 1000 行分批
  写入（Postgres 单条语句 65535 参数上限，>13107 章一次写入必失败）；
  50MB TXT 约 1.7 万章，进度/高亮/笔记的 `chapterIndex` zod 上限已放宽到 10 万。
  逐本错误只透传业务白名单文案，数据库/驱动错误一律返回通用文案（原始错误
  含完整 SQL 与书内容，只记服务端日志）。同一文件重复导入会产生两本相同的书
  （Issue 未要求去重，允许重复）。
- 残留风险（已接受）：`req.formData()` 会把整包先缓冲进内存，路由层没有流式
  multipart 解析；3×50MB 场景峰值仍可能数百 MB。真正的上传硬上限应在反代层
  做（Pi 目前无反代）。
- 管理员推书仍走 `createSystemBookAction`（单本，EPUB 约 10MB 上限），与用户
  导入路径分开。

## 生产库（树莓派）上架步骤

```bash
# 1. 先备份（不要跳过）
bash scripts/backup.sh        # 或按 docs/deploy-raspberry-pi.md 的备份步骤
# 2. 拉最新 main，迁移到 0014（先确认 node --version >= 22.18，种子脚本直接跑 .ts 源码需要类型剥离）
npm run db:migrate            # 或按部署方式跑 migrate
# 3. 跑种子（联网下载 8 本全文，约 4 MB；单本下载 30 秒超时）
npm run seed:books
# 4. 核对：8 本书、user_id 全为 NULL；重跑一次应为“新上架 0 本，跳过 8 本”
```
