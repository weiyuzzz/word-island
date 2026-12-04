# ECDICT 词典匹配库（Issue #96）

书屿用 ECDICT 做全局词典匹配库：导入单词时只需给英文单词，其余字段
（词性、音标、中文释义、例句）自动从词典匹配；词典里没有的词才需要用户
自己补充。功能 B（自动匹配导入）依赖本库。

## 数据源与许可证

- 数据源：GitHub [skywind3000/ECDICT](https://github.com/skywind3000/ECDICT)
  的 `ecdict.csv`（UTF-8，约两百多万条，当前仓库里的基础版约 76 万词条）。
- 许可证：**MIT License**（Copyright (c) 2025 Linwei），允许自由使用、
  复制、修改与分发（含商用），条件是保留版权声明。本项目不随仓库分发
  ECDICT 原始数据，只在部署时由运维一次性导入，MIT 义务已随本文档说明。
- 字段说明见 ECDICT README「数据格式」一节：`word / phonetic /
  definition（英文释义）/ translation（中文翻译）/ pos / collins /
  oxford / tag / bnc / frq / exchange`，另有本项目不用的 `detail /
  audio` 两列。

## 词典表

`dictionary_entries`（迁移 `0006_misty_bloodscream`）：

| 列 | 说明 |
| --- | --- |
| `id` | 自增主键 |
| `user_id` | 全局共享：恒为 NULL，不按用户隔离 |
| `word` | 单词原文 |
| `word_key` | 归一化小写词形（`normalizeWord`），**唯一索引** |
| `phonetic` / `definition` / `translation` / `pos` | 音标 / 英文释义 / 中文翻译 / 词性 |
| `collins` | 柯林斯星级 0–5，空 = 未标注 |
| `oxford` | 是否牛津 3000 核心词 |
| `tag` | 考试标签（zk / gk / cet4 等），空格分隔 |
| `bnc` / `frq` | BNC / 当代语料库词频顺序，空 = 未收录 |
| `exchange` | 词形变化，`/` 分隔 |

词典表与学习数据完全隔离：词库总数、学习进度、复习计数只读 `words` /
`word_progress` 表（见 `src/server/dashboard.ts` `getStats`），导入再
多词典行也不会影响统计。

## 一次性导入

```bash
# 1. 下载 ecdict.csv 到仓库外（不要放进仓库、不要提交；脚本会拒绝仓库内的路径）
curl -L -o /tmp/ecdict.csv https://raw.githubusercontent.com/skywind3000/ECDICT/master/ecdict.csv

# 2. 确保数据库已迁移到 0006（含 dictionary_entries 表）
npm run db:migrate

# 3. 导入（DATABASE_URL 取 .env；约两百多万行，分块流式解析，内存占用只与单批有关）
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/app_db \
  node scripts/import-ecdict.ts /tmp/ecdict.csv

# 冒烟测试：只导前 1000 行
node scripts/import-ecdict.ts /tmp/ecdict.csv --limit 1000
# 改每批行数（默认 1000）
node scripts/import-ecdict.ts /tmp/ecdict.csv --batch-size 5000
```

- 重复跑是幂等的：`word_key` 冲突时跳过（`ON CONFLICT DO NOTHING`），
  已入库的行不会重复插入；中途失败重跑即可续上。
- 导入脚本：`scripts/import-ecdict.ts`（`importEcdictCsv` 可供测试调用）；
  流式 CSV 解析器：`src/lib/ecdict-csv.ts`（处理引号字段里的逗号、换行
  与 `""` 转义，不整文件读进内存）。

## 查询链路

`src/server/reading.ts` `lookupWord` 的顺序（Issue #96 锁定）：

```
用户词库 → 内置词表 → ECDICT 表 → 在线词典（dictionaryapi.dev）
```

- ECDICT 命中时返回中文翻译（`meaningLang: "zh"`）；只有英文释义、无
  中文翻译时返回英文释义（`meaningLang: "en"`），仍优先于在线 API。
- 每步先试原形 `key` 再试词元 `lemma`（`lemmatize`），与用户词库一致。
- 返回值带 `source: "vocab" | "builtin" | "ecdict" | "api"`，便于排障
  与测试断言命中来源。

## 测试

`src/server/__tests__/dictionary.test.ts`（小样本夹具
`src/server/__tests__/fixtures/ecdict-sample.csv`，9 行）：

- 流式解析：引号字段里的逗号、换行与 `""` 转义正确还原；表头不符抛错
- 导入：字段映射正确、`user_id` 为 NULL、重复跑幂等、唯一索引存在
- 链路顺序：用户词库 / 内置词表 / ECDICT / 在线 API 各优先一级，
  且 ECDICT 命中时不调在线 API
- 隔离：词典行不计入 `getStats()` 的词库总数与复习计数
