# AI 例句生成（Issue #137）

每词两句 AI 例句（日常口语 + 学术 / 雅思风格，各带中文翻译），按需生成、全局缓存。

## 入口

| 入口 | 位置 | 说明 |
| --- | --- | --- |
| 导入复核页批量补齐 | 词库 → 导入 → 粘贴 → 下一步后的复核页 | 顶部「其中 X 个词没有例句」+「AI 补齐例句（X 个）」；仅已匹配缺例句的词；圆环显示真实进度；失败的词单独列出可重试 |
| 待补充行单行生成 | 复核页待补充列 | 填好中文意思后，例句栏下方出现「AI 生成例句」 |
| 词卡单个生成 | 词库 → 点单词 → 详情 | 无例句且无缓存时显示「生成例句」 |
| 内置词表预生成 | 后台管理 → AI 例句预生成 | 管理员专用；每次最多 200 个未缓存词 |

CSV / JSON 直导路径没有复核页，保持原样；其词的例句可用词卡按钮后续补。

## 存储

新表 `word_examples`（迁移 0009）：

- `word_key` 归一化小写单词，唯一索引；`user_id` 恒为 NULL，全站共用
- `examples` JSONB `[{en, zh, register}]`，register 为 `daily`（日常）或 `academic`（学术）
- `model`、`prompt_version`、时间戳

用户自己改的例句存在自己词条的 `words.example` 字段上，作为 override，不写这张表。
词卡详情优先展示自改例句，其次展示缓存里的两句（与自改例句去重）；阅读划词词卡同样展示。

## 配额与成本

- 免费用户每人每天 50 次 AI 调用，管理员无限制；50 次计的是 API 调用次数，
  一次调用带 20 个词（实际每天最多 1000 词）。
- 配额与长难句解析共用同一个 50/天计数器（`aiDailyQuota`），判断只收在
  `src/server/examples.ts` 的 `checkExamplesQuota` 里。
- 缓存命中不计配额；上游调用失败时返还本次扣减；超限额时剩余词记为配额失败，
  不抛错、不阻塞学习。
- 没有「换一批」：缓存一经写入不再覆盖，不满意请自行编辑词条例句。

## 生成质量

- 走现有 `src/server/ai.ts` 的 `callAI`（OpenAI 兼容，服务端 key，温度 0.3）；
  提示词锁死 JSON 格式，每句必须包含该词（按主词义，v1 取第一个释义段）。
- 返回校验（JSON 解析、每句含词、中文非空），失败重试一次，再失败显示
  「暂时生成不了」，不阻塞学习。
- AI 未配置（无 `AI_API_KEY` / `AI_BASE_URL`）时所有入口隐藏。

## 实现位置

- `src/server/examples.ts`：生成 / 缓存 / 配额 / 预生成
- `src/server/actions.ts`：`generateExamplesAction` / `pregenerateBuiltinExamplesAction`
- `src/components/vocab/example-sentences.tsx`：共享展示组件
- 读路径：`getWords` 返回 `cachedExamples`；`lookupWord` 返回 `examples` 与 `userExample`
- 测试：`src/server/__tests__/ai-examples.test.ts`（mock AI，不碰真实服务）
