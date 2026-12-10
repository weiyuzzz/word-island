import { sql } from "drizzle-orm";
import {
  boolean,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type { EventPayload, RunReportWord } from "@/lib/game/model";
import type { QuestionRecord, RaidWave, WordExample } from "@/lib/types";

/** 二进制音频存储 */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
});

// ---------- 单词发音缓存（按归一化单词 + 口音存储，导入时预取） ----------

export const wordAudio = pgTable("word_audio", {
  wordKey: text("word_key").notNull(),
  accent: text("accent").notNull().default("us"), // us | uk
  audio: bytea("audio").notNull(),
  contentType: text("content_type").notNull().default("audio/mpeg"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("word_audio_key_accent_idx").on(t.wordKey, t.accent)]);

// ---------- ECDICT 全局词典查询表（Issue #96） ----------

/**
 * ECDICT 英汉词典匹配库：独立的全局词典查询表，不进学习词库。
 * - 全局共享：user_id 恒为 NULL，不按用户隔离；词典数据不计入任何学习统计
 *   （词库总数 / 学习进度 / 复习计数都只读 words / word_progress 表）。
 * - 数据源：skywind3000/ECDICT（MIT 许可证），ecdict.csv 由一次性导入脚本
 *   写入，见 scripts/import-ecdict.ts 与 docs/dictionary.md。
 * - word_key 为归一化小写词形（normalizeWord），唯一索引；查询时先试原形
 *   key，再试词元 lemma，与 lookupWord 其余环节一致。
 */
export const dictionaryEntries = pgTable(
  "dictionary_entries",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"), // 全局共享：恒为 NULL
    word: text("word").notNull(),
    wordKey: text("word_key").notNull(),
    phonetic: text("phonetic").notNull().default(""),
    definition: text("definition").notNull().default(""), // 英文释义
    translation: text("translation").notNull().default(""), // 中文翻译
    pos: text("pos").notNull().default(""),
    collins: integer("collins"), // 柯林斯星级 0-5，空 = 未标注
    oxford: boolean("oxford").notNull().default(false), // 是否牛津 3000 核心词
    tag: text("tag").notNull().default(""), // 考试标签，空格分隔
    bnc: integer("bnc"), // BNC 词频顺序，空 = 未收录
    frq: integer("frq"), // 当代语料库词频顺序，空 = 未收录
    exchange: text("exchange").notNull().default(""), // 词形变化，/ 分隔
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("dictionary_entries_word_key_idx").on(t.wordKey)],
);

// ---------- AI 例句全局缓存（Issue #137） ----------

/**
 * AI 例句缓存：每个词只生成一次，全站共用（user_id 恒为 NULL，不按用户隔离）。
 * - examples 为两句 [{en, zh, register}]：一句日常口语 + 一句学术 / 雅思风格，
 *   同一次 AI 调用生成；按主词义（第一个释义段）生成。
 * - 用户自己改的例句存在自己词条的 words.example 字段上，作为 override，
 *   不写这张表；缓存命中不计 AI 配额。
 * - 成本上限是词表大小，不是用户数；没有「换一批」，缓存一经写入不再覆盖。
 */
export const wordExamples = pgTable(
  "word_examples",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"), // 全局共享：恒为 NULL
    word: text("word").notNull(),
    wordKey: text("word_key").notNull(),
    examples: jsonb("examples").$type<WordExample[]>().notNull(),
    model: text("model").notNull().default(""),
    promptVersion: integer("prompt_version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("word_examples_word_key_idx").on(t.wordKey)],
);

// ---------- 账号 ----------

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  username: text("username").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  role: text("role").notNull().default("user"), // admin | user
  // Issue #22：管理员创建账号时置位，用户首次登录后必须先改密才能正常使用；
  // 自行注册的账号不置位；迁移默认值 false，存量用户不受影响。
  mustChangePassword: boolean("must_change_password").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const sessions = pgTable(
  "sessions",
  {
    // 会话 token 即主键（天然唯一；Issue #173 N8 所说的“token 加唯一索引”已由主键满足）
    token: text("token").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    // 管理员二次验证（Issue #10）：服务端标志，记录该会话最近一次通过密码
    // 二次确认的时间。NULL = 未验证。客户端 cookie 里只有随机会话 token，
    // 验证状态本身不存在于客户端，因此无法伪造；登出删除会话行即失效。
    adminVerifiedUntil: timestamp("admin_verified_until", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  // Issue #173 N8：按 userId 查会话（登录回收旧会话）与按 expiresAt 清理过期会话走索引
  (t) => [index("sessions_user_idx").on(t.userId), index("sessions_expires_idx").on(t.expiresAt)],
);

// ---------- 学习数据（全部按 user_id 隔离，每个用户拥有独立的词库与进度副本） ----------

export const players = pgTable(
  "players",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    name: text("name").notNull().default("岛主"),
  coins: integer("coins").notNull().default(120),
  xp: integer("xp").notNull().default(0),
  streak: integer("streak").notNull().default(0),
  bestStreak: integer("best_streak").notNull().default(0),
  lastStudyDate: text("last_study_date"),
  dailyGoal: integer("daily_goal").notNull().default(30),
  lastLoginRewardDate: text("last_login_reward_date"),
  totalAnswered: integer("total_answered").notNull().default(0),
  totalCorrect: integer("total_correct").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  // Issue #25：按 userId 查玩家行（如 finishArticle 结算）走索引
  (t) => [index("players_user_idx").on(t.userId)],
);

export const decks = pgTable(
  "decks",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    slug: text("slug"),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    kind: text("kind").notNull().default("custom"), // builtin | custom
    color: text("color").notNull().default("ocean"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("decks_user_slug_idx").on(t.userId, t.slug)],
);

export const words = pgTable(
  "words",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    deckId: integer("deck_id")
      .notNull()
      .references(() => decks.id, { onDelete: "cascade" }),
    word: text("word").notNull(),
    wordKey: text("word_key").notNull(),
    phonetic: text("phonetic").notNull().default(""),
    pos: text("pos").notNull().default(""),
    meaning: text("meaning").notNull(),
    example: text("example").notNull().default(""),
    translation: text("translation").notNull().default(""),
    difficulty: integer("difficulty").notNull().default(2),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("words_deck_word_key_idx").on(t.deckId, t.wordKey),
    // Issue #25：按 userId 查用户词库走索引
    index("words_user_idx").on(t.userId),
  ],
);

export const wordProgress = pgTable(
  "word_progress",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    wordId: integer("word_id")
      .notNull()
      .unique()
      .references(() => words.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("new"), // new | learning | review | mastered
    proficiency: integer("proficiency").notNull().default(0),
    streak: integer("streak").notNull().default(0),
    correctCount: integer("correct_count").notNull().default(0),
    wrongCount: integer("wrong_count").notNull().default(0),
    // 高频错词权重与攻克模型（Issue #60）：weight 权重 w，spellStreak 连续拼对 s，
    // reviewStreak 复习连续答对 k，conquered 是否已攻克
    weight: doublePrecision("weight").notNull().default(1),
    spellStreak: integer("spell_streak").notNull().default(0),
    reviewStreak: integer("review_streak").notNull().default(0),
    conquered: boolean("conquered").notNull().default(false),
    // 熟悉程度（Issue #98）：known=true 的词永久退出全部复习队列——
    // 与 #60 的 conquered 不同：conquered 是连对 5 次后 21 天再复查一次，
    // known 是直接出局（复习抽样、错词池、待复习计数全部排除），
    // 权重与攻克模型字段一律不动；统计页“恢复复习”可把 known 复位。
    known: boolean("known").notNull().default(false),
    lapses: integer("lapses").notNull().default(0),
    intervalMinutes: integer("interval_minutes").notNull().default(0),
    lastReviewedAt: timestamp("last_reviewed_at", { withTimezone: true }),
    nextReviewAt: timestamp("next_review_at", { withTimezone: true }),
    firstLearnedAt: timestamp("first_learned_at", { withTimezone: true }),
    masteredAt: timestamp("mastered_at", { withTimezone: true }),
  },
  (t) => [
    index("word_progress_next_review_idx").on(t.nextReviewAt),
    // Issue #25：按 userId 查用户进度走索引
    index("word_progress_user_idx").on(t.userId),
    // Issue #174 N2：待复习队列按 (user_id, next_review_at) 查 + 排序
    // （createSession 的 due 查询：user 维度经 words join 限定，word_progress
    // 侧按 next_review_at <= now 过滤并 order by next_review_at）
    index("word_progress_user_next_review_idx").on(t.userId, t.nextReviewAt),
  ],
);

export const reviewLogs = pgTable(
  "review_logs",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    wordId: integer("word_id")
      .notNull()
      .references(() => words.id, { onDelete: "cascade" }),
    sessionId: integer("session_id"),
    mode: text("mode").notNull(),
    correct: boolean("correct").notNull(),
    quality: integer("quality").notNull(),
    responseMs: integer("response_ms").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("review_logs_created_idx").on(t.createdAt),
    // Issue #25：按 userId 查用户复习记录走索引
    index("review_logs_user_idx").on(t.userId),
  ],
);

export const studySessions = pgTable(
  "study_sessions",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    deckId: integer("deck_id"),
  deckName: text("deck_name").notNull().default("全部词库"),
  kind: text("kind").notNull().default("mixed"),
  questions: jsonb("questions").$type<QuestionRecord[]>().notNull(),
  total: integer("total").notNull(),
  answered: integer("answered").notNull().default(0),
  correct: integer("correct").notNull().default(0),
  currentStreak: integer("current_streak").notNull().default(0),
  bestStreak: integer("best_streak").notNull().default(0),
  coinsEarned: integer("coins_earned").notNull().default(0),
  xpEarned: integer("xp_earned").notNull().default(0),
  bonusCoins: integer("bonus_coins").notNull().default(0),
  bonusXp: integer("bonus_xp").notNull().default(0),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  // Issue #25：按 userId 查用户学习会话走索引
  (t) => [index("study_sessions_user_idx").on(t.userId)],
);

export const dailyStats = pgTable(
  "daily_stats",
  {
    userId: integer("user_id"),
    date: text("date").notNull(), // YYYY-MM-DD
    newLearned: integer("new_learned").notNull().default(0),
    reviewed: integer("reviewed").notNull().default(0),
    correct: integer("correct").notNull().default(0),
    total: integer("total").notNull().default(0),
    coinsEarned: integer("coins_earned").notNull().default(0),
    xpEarned: integer("xp_earned").notNull().default(0),
    sessionsCompleted: integer("sessions_completed").notNull().default(0),
    bestStreak: integer("best_streak").notNull().default(0),
    articlesRead: integer("articles_read").notNull().default(0),
    readingSeconds: integer("reading_seconds").notNull().default(0),
  },
  (t) => [uniqueIndex("daily_stats_user_date_idx").on(t.userId, t.date)],
);

export const buildings = pgTable(
  "buildings",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    type: text("type").notNull(),
    level: integer("level").notNull().default(1),
    slot: integer("slot").notNull(),
    builtAt: timestamp("built_at", { withTimezone: true }).notNull().defaultNow(),
    upgradedAt: timestamp("upgraded_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("buildings_user_slot_idx").on(t.userId, t.slot)],
);

export const taskClaims = pgTable(
  "task_claims",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    date: text("date").notNull(),
    taskKey: text("task_key").notNull(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("task_claims_user_date_key_idx").on(t.userId, t.date, t.taskKey)],
);

export const achievements = pgTable(
  "achievements",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    key: text("key").notNull(),
    unlockedAt: timestamp("unlocked_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("achievements_user_key_idx").on(t.userId, t.key)],
);

// ---------- 探索 / 战斗 / 任务 / 道具 ----------

export const explorations = pgTable(
  "explorations",
  {
  id: serial("id").primaryKey(),
  userId: integer("user_id"),
  regionKey: text("region_key").notNull(),
  status: text("status").notNull().default("active"), // active | finished | retreated
  totalEvents: integer("total_events").notNull().default(0),
  resolvedEvents: integer("resolved_events").notNull().default(0),
  hearts: integer("hearts").notNull().default(3),
  maxHearts: integer("max_hearts").notNull().default(3),
  answered: integer("answered").notNull().default(0),
  correct: integer("correct").notNull().default(0),
  currentStreak: integer("current_streak").notNull().default(0),
  bestStreak: integer("best_streak").notNull().default(0),
  coinsEarned: integer("coins_earned").notNull().default(0),
  xpEarned: integer("xp_earned").notNull().default(0),
  monstersDefeated: integer("monsters_defeated").notNull().default(0),
  chestsFound: integer("chests_found").notNull().default(0),
  bonusCoins: integer("bonus_coins").notNull().default(0),
  bonusXp: integer("bonus_xp").notNull().default(0),
  itemsFound: jsonb("items_found").$type<string[]>().notNull().default([]),
  report: jsonb("report").$type<RunReportWord[]>().notNull().default([]),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  // #24：每用户同时最多一场进行中的远征（部分唯一索引；userId 为 NULL 的
  // 遗留行互不冲突）。startExploration 插远征时用 ON CONFLICT DO NOTHING
  // 兜底，事务内先查 active 仍保留作快速失败路径。
  // 注意：where 必须用 sql 原生字面量写 'active'——用 eq(t.status, "active")
  // 时 drizzle-kit 会把值生成为 $1 占位符，migrator 无参执行会报错
  // （there is no parameter $1）。
  (t) => [
    uniqueIndex("explorations_user_active_idx").on(t.userId).where(sql`${t.status} = 'active'`),
    // Issue #25：部分唯一索引只覆盖进行中的远征，按 userId 查全部远征另需普通索引
    index("explorations_user_idx").on(t.userId),
  ],
);

export const explorationEvents = pgTable(
  "exploration_events",
  {
    id: serial("id").primaryKey(),
    explorationId: integer("exploration_id")
      .notNull()
      .references(() => explorations.id, { onDelete: "cascade" }),
    eventKey: text("event_key").notNull(),
    kind: text("kind").notNull(),
    position: integer("position").notNull(),
    status: text("status").notNull().default("pending"), // pending | resolved
    payload: jsonb("payload").$type<EventPayload>().notNull(),
    coinsEarned: integer("coins_earned").notNull().default(0),
    xpEarned: integer("xp_earned").notNull().default(0),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [index("exploration_events_run_idx").on(t.explorationId)],
);

export const playerQuests = pgTable(
  "player_quests",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    questKey: text("quest_key").notNull(),
    npcKey: text("npc_key").notNull(),
    progress: integer("progress").notNull().default(0),
    target: integer("target").notNull().default(1),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("player_quests_user_key_idx").on(t.userId, t.questKey)],
);

export const inventory = pgTable(
  "inventory",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    itemKey: text("item_key").notNull(),
    qty: integer("qty").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("inventory_user_item_idx").on(t.userId, t.itemKey)],
);

export const purchases = pgTable(
  "purchases",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    itemKey: text("item_key").notNull(),
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    price: integer("price").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  // Issue #25：按 userId 查用户购买记录走索引
  (t) => [index("purchases_user_idx").on(t.userId)],
);

export const regionProgress = pgTable(
  "region_progress",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    regionKey: text("region_key").notNull(),
    runs: integer("runs").notNull().default(0),
    eventsResolved: integer("events_resolved").notNull().default(0),
    monstersDefeated: integer("monsters_defeated").notNull().default(0),
    chestsFound: integer("chests_found").notNull().default(0),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("region_progress_user_region_idx").on(t.userId, t.regionKey)],
);

// ---------- 书屿：文章池 / 每日推送 / 划词高亮 / 阅读笔记 ----------

/** 全局共享的文章内容池（所有用户读同一份）；
 *  用户导入文章（Issue #125）也存在这里以复用阅读器，但 ownerId 非空，
 *  source='user-import'，且 expiresAt 置为过去、url 为空，见 user-articles.ts。 */
export const articles = pgTable(
  "articles",
  {
    id: serial("id").primaryKey(),
    source: text("source").notNull().default("manual"), // conversation | guardian | bbc | manual | user-import
    title: text("title").notNull(),
    author: text("author").notNull().default(""),
    url: text("url"), // 手动导入可为空
    /** Issue #125：用户导入文章的归属（NULL = 公共/管理员推送文章）；仅本人可见 */
    ownerId: integer("owner_id"),
    /** Issue #125：链接导入时的原文链接（url 保持 NULL，避免多人导入同一链接撞唯一索引） */
    sourceUrl: text("source_url"),
    topic: text("topic").notNull().default("general"),
    paragraphs: jsonb("paragraphs").$type<string[]>().notNull(),
    wordCount: integer("word_count").notNull().default(0),
    level: integer("level").notNull().default(3), // 1-5 难度
    /** 预计算的词元 → 出现次数（含原形与简单屈折变化），推荐打分用 */
    vocabIndex: jsonb("vocab_index").$type<Record<string, number>>().notNull(),
    /** 新闻类文章的保质期，过期后不再推送 */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("articles_url_idx").on(t.url), index("articles_owner_idx").on(t.ownerId)],
);

/** 每用户每日三槽位投递：deep 精读（关联学习词）/ broad 泛读（难度匹配）/ news 热读（今日新闻） */
export const articleDeliveries = pgTable(
  "article_deliveries",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    articleId: integer("article_id")
      .notNull()
      .references(() => articles.id, { onDelete: "cascade" }),
    slot: text("slot").notNull(), // deep | broad | news
    deliverDate: text("deliver_date").notNull(), // YYYY-MM-DD
    reason: text("reason").notNull().default(""),
    status: text("status").notNull().default("unread"), // unread | reading | finished
    progressParagraph: integer("progress_paragraph").notNull().default(0),
    readSeconds: integer("read_seconds").notNull().default(0),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("article_deliveries_user_slot_date_idx").on(t.userId, t.slot, t.deliverDate)],
);

/**
 * Issue #129：被「换一篇」换掉的投递归档（往期推荐文章区的数据源之一）。
 * replaceDelivery 不再直接丢弃旧投递行：先把旧行抄进这里，再删投递行、生成新投递。
 * 往期投递（deliverDate < today）本身保留在 article_deliveries 里，两者合并即往期推荐。
 */
export const articleDeliveryReplacements = pgTable(
  "article_delivery_replacements",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    articleId: integer("article_id")
      .notNull()
      .references(() => articles.id, { onDelete: "cascade" }),
    slot: text("slot").notNull(), // deep | broad | news（被换掉时的槽位）
    deliverDate: text("deliver_date").notNull(), // YYYY-MM-DD（被换掉时的投递日）
    reason: text("reason").notNull().default(""),
    replacedAt: timestamp("replaced_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("article_delivery_replacements_user_date_idx").on(t.userId, t.deliverDate),
    // 同一用户同一天同一槽位同一文章只归档一次：并发「换一篇」两路同时读到旧行时，
    // 归档插入以该索引为冲突目标做 onConflictDoNothing，不产生重复归档行。
    uniqueIndex("article_delivery_replacements_user_article_slot_date_idx").on(t.userId, t.articleId, t.slot, t.deliverDate),
  ],
);

/** 划词高亮（纯视觉标记） */
export const articleHighlights = pgTable(
  "article_highlights",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    articleId: integer("article_id")
      .notNull()
      .references(() => articles.id, { onDelete: "cascade" }),
    paragraphIndex: integer("paragraph_index").notNull(),
    startOffset: integer("start_offset").notNull(),
    endOffset: integer("end_offset").notNull(),
    text: text("text").notNull(),
    color: text("color").notNull().default("sun"), // sun | leaf | ocean
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("article_highlights_user_article_idx").on(t.userId, t.articleId)],
);

/** 岛屿保卫战：每日怪物潮（惰性生成，答题击退） */
export const islandRaids = pgTable(
  "island_raids",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    /** 生成日期 YYYY-MM-DD，每天最多一场 */
    day: text("day").notNull(),
    waves: jsonb("waves").$type<RaidWave[]>().notNull(),
    status: text("status").notNull().default("active"), // active | won | lost
    wavesTotal: integer("waves_total").notNull().default(0),
    wavesResolved: integer("waves_resolved").notNull().default(0),
    hearts: integer("hearts").notNull().default(3),
    maxHearts: integer("max_hearts").notNull().default(3),
    coinsEarned: integer("coins_earned").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  // #24：(userId, day) 唯一，每用户每天最多一条保卫战记录；
  // ensureTodayRaid 并发插入时用 ON CONFLICT DO NOTHING 兜底后重查。
  (t) => [uniqueIndex("island_raids_user_day_idx").on(t.userId, t.day)],
);

export const legacyGameSettlements = pgTable("legacy_game_settlements", {
  source: text("source").$type<"exploration" | "raid">().notNull(),
  legacyId: integer("legacy_id").notNull(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  coins: integer("coins").notNull(),
  refundedTea: boolean("refunded_tea").notNull(),
  settledAt: timestamp("settled_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.source, t.legacyId] }),
  index("legacy_game_settlements_user_idx").on(t.userId),
]);

/** 阅读笔记：表达 / 词组 / 语法 / 长难句，note_key 用于复现归并 */
export const articleNotes = pgTable(
  "article_notes",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    articleId: integer("article_id")
      .notNull()
      .references(() => articles.id, { onDelete: "cascade" }),
    paragraphIndex: integer("paragraph_index").notNull().default(0),
    startOffset: integer("start_offset").notNull().default(0),
    endOffset: integer("end_offset").notNull().default(0),
    quote: text("quote").notNull(),
    noteKey: text("note_key").notNull().default(""),
    noteType: text("note_type").notNull().default("phrase"), // expression | phrase | grammar | long_sentence
    content: text("content").notNull().default(""),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    familiarity: text("familiarity").notNull().default("unmarked"), // unmarked | familiar | ok | forgotten
    markedAt: timestamp("marked_at", { withTimezone: true }),
    aiAnalysis: text("ai_analysis"),
    wordId: integer("word_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("article_notes_user_idx").on(t.userId), index("article_notes_user_key_idx").on(t.userId, t.noteKey)],
);

// ---------- Word Collector 联动（Issue #115）：应用令牌与采集箱 ----------

/**
 * 应用令牌（Issue #115）：Collect 桌面应用登录后签发的同步凭证。
 * - 服务端只存 token 的 sha256 hex，原始 token 只在签发时返回一次；
 * - 一台设备一个令牌，撤销一台不影响其他台；每账号最多 5 台活跃设备；
 * - 有效期 90 天，lastUsedAt 每次验 token 时刷新。
 */
export const appTokens = pgTable(
  "app_tokens",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    deviceName: text("device_name").notNull().default(""),
    deviceOs: text("device_os").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [index("app_tokens_user_idx").on(t.userId)],
);

/**
 * 采集箱（Issue #115）：Collect 划词 / 网页手动添加 / 书屿划词收进来的词，
 * 在这里审核后批量导入词库。采集时不去重（同一词采两次就是两行），
 * 因此不建 word 唯一约束；去重只在导入词库时做（matchPastedWords）。
 * status：pending 待处理 / imported 已导入 / ignored 已忽略（忽略不记黑名单）。
 */
export const inboxWords = pgTable(
  "inbox_words",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id").notNull(),
    word: text("word").notNull(),
    wordKey: text("word_key").notNull(),
    source: text("source").notNull().default(""),
    status: text("status").notNull().default("pending"), // pending | imported | ignored
    capturedAt: timestamp("captured_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("inbox_words_user_status_created_idx").on(t.userId, t.status, t.createdAt)],
);

// ---------- 书架：书籍 / 章节 / 阅读进度（Issue #126） ----------
//
// 书是 #127（用户导入英文书）、#128（管理员推书）、#129（首页 UI）的地基。
// 书架是独立通道：书籍不进 article_deliveries，不占每日三槽名额，不参与
// 每日推送生成；读完奖励与文章一致（150 金币 / 50 XP，见 books.ts）。
// 章节正文存为 paragraphs（jsonb string[]），与 articles.paragraphs 同构，
// 因此书籍章节可直接复用现有 ReaderView（划词查卡 / 高亮 / 笔记 / 进度）。

/**
 * 书籍：userId 为 NULL = 系统书（所有用户可见，管理员推书用）；
 * 有值 = 该用户的私有书（仅本人可见、可删）。
 * source：txt | epub | manual（预留）| system（预留）。
 */
export const books = pgTable(
  "books",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    title: text("title").notNull(),
    author: text("author").notNull().default(""),
    source: text("source").notNull().default("txt"), // txt | epub | manual | system
    totalChapters: integer("total_chapters").notNull().default(0),
    wordCount: integer("word_count").notNull().default(0),
    level: integer("level").notNull().default(3), // 1-5 难度，与 articles.level 同标尺
    /** 推荐 / 置顶（Issue #128）：仅系统书可标，书架里排在前面 */
    recommended: boolean("recommended").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("books_user_idx").on(t.userId),
    // 系统书同名唯一（Issue #128）：并发重跑种子 / 两人同时推同名书时，
    // 先查后写在 READ COMMITTED 下防不住并发，唯一索引是最后防线；
    // 用户书 userId 非 NULL，不受影响
    // 注意：where 子句用 sql 模板写字面量 'system'——用 and()/eq() 时
    // drizzle-kit 会把字面量生成为 $1 占位符，app 的迁移器执行时不绑定参数，
    // 0014 会在 CREATE INDEX 处失败；字面量形式生成的 SQL 可直接执行
    uniqueIndex("books_system_title_uidx").on(t.title).where(sql`${t.userId} IS NULL AND ${t.source} = 'system'`),
  ],
);

/** 章节：chapterIndex 从 0 起，与段落进度下标保持同一 0-based 约定 */
export const chapters = pgTable(
  "chapters",
  {
    id: serial("id").primaryKey(),
    bookId: integer("book_id")
      .notNull()
      .references(() => books.id, { onDelete: "cascade" }),
    chapterIndex: integer("chapter_index").notNull(),
    title: text("title").notNull(),
    paragraphs: jsonb("paragraphs").$type<string[]>().notNull(),
    wordCount: integer("word_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("chapters_book_index_idx").on(t.bookId, t.chapterIndex)],
);

/** 每用户每本书一行进度：当前章节 + 章内段落，断点续读只读这一行 */
export const bookProgress = pgTable(
  "book_progress",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    bookId: integer("book_id")
      .notNull()
      .references(() => books.id, { onDelete: "cascade" }),
    chapterIndex: integer("chapter_index").notNull().default(0),
    paragraphIndex: integer("paragraph_index").notNull().default(0),
    readSeconds: integer("read_seconds").notNull().default(0),
    status: text("status").notNull().default("reading"), // reading | finished
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("book_progress_user_book_idx").on(t.userId, t.bookId)],
);

/** 书籍划词高亮：与 article_highlights 同形，键改为 (bookId, chapterIndex) */
export const bookHighlights = pgTable(
  "book_highlights",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    bookId: integer("book_id")
      .notNull()
      .references(() => books.id, { onDelete: "cascade" }),
    chapterIndex: integer("chapter_index").notNull(),
    paragraphIndex: integer("paragraph_index").notNull(),
    startOffset: integer("start_offset").notNull(),
    endOffset: integer("end_offset").notNull(),
    text: text("text").notNull(),
    color: text("color").notNull().default("sun"), // sun | leaf | ocean
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("book_highlights_user_book_idx").on(t.userId, t.bookId)],
);

/** 书籍阅读笔记：与 article_notes 同形，键改为 (bookId, chapterIndex) */
export const bookNotes = pgTable(
  "book_notes",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id"),
    bookId: integer("book_id")
      .notNull()
      .references(() => books.id, { onDelete: "cascade" }),
    chapterIndex: integer("chapter_index").notNull(),
    paragraphIndex: integer("paragraph_index").notNull().default(0),
    startOffset: integer("start_offset").notNull().default(0),
    endOffset: integer("end_offset").notNull().default(0),
    quote: text("quote").notNull(),
    noteKey: text("note_key").notNull().default(""),
    noteType: text("note_type").notNull().default("phrase"), // expression | phrase | grammar | long_sentence
    content: text("content").notNull().default(""),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    familiarity: text("familiarity").notNull().default("unmarked"), // unmarked | familiar | ok | forgotten
    markedAt: timestamp("marked_at", { withTimezone: true }),
    aiAnalysis: text("ai_analysis"),
    wordId: integer("word_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("book_notes_user_book_idx").on(t.userId, t.bookId), index("book_notes_user_key_idx").on(t.userId, t.noteKey)],
);
