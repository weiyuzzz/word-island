import { z } from "zod";

const WORD_INPUT = z.object({
  word: z.string().trim().min(1).max(64),
  phonetic: z.string().trim().max(128),
  pos: z.string().trim().max(32),
  meaning: z.string().trim().min(1).max(256),
  example: z.string().trim().max(512),
  translation: z.string().trim().max(512),
  difficulty: z.number().int().min(1).max(5),
});

const SESSION_KIND = z.enum(["mixed", "review", "new", "dictation", "review_dictation", "new_dictation", "wrong", "wrong_dictation", "weak", "weak_dictation"]);
const WORD_STATUS = z.enum(["new", "learning", "review", "mastered"]);
const IMPORT_FORMAT = z.enum(["csv", "json"]);

export const schemas = {
  startSession: z.object({
    deckId: z.number().int().positive().nullable(),
    kind: SESSION_KIND,
    size: z.number().int().min(1).max(200),
  }),
  answer: z.object({
    sessionId: z.number().int().positive(),
    // Issue #147：答题 index 上限须与 SESSION_SIZE_MAX=200 对齐（200 题 → index 0..199），
    // 旧 max(99) 会让 101–200 题的会话从第 101 题起被 zod 以“参数校验失败”拒绝
    index: z.number().int().min(0).max(199),
    answer: z.string().trim().min(1).max(128),
    responseMs: z.number().int().min(0).max(600000),
    usedHint: z.boolean(),
  }),
  finishSession: z.number().int().positive(),
  claimTask: z.string().trim().min(1).max(64),
  updateDailyGoal: z.number().int().min(1).max(200),
  build: z.object({
    type: z.string().trim().min(1).max(32),
    slot: z.number().int().min(0).max(29),
  }),
  upgrade: z.number().int().positive(),
  removeBuilding: z.number().int().positive(),
  moveBuilding: z.object({
    id: z.number().int().positive(),
    slot: z.number().int().min(0).max(29),
  }),
  placeFromInventory: z.object({
    itemKey: z.string().trim().min(1).max(64),
    slot: z.number().int().min(0).max(29),
  }),
  isleSlug: z.string().trim().min(1).max(40),
  themeKey: z.enum(["tropical", "aurora", "sunset"]),
  resolveRaidWave: z.object({
    raidId: z.number().int().positive(),
    waveIndex: z.number().int().min(0).max(11),
    answerIndex: z.number().int().min(0).max(5),
  }),
  getWords: z.object({
    deckId: z.number().int().positive().nullable(),
    q: z.string().trim().max(128).optional(),
    status: z.union([WORD_STATUS, z.literal("all")]).optional(),
    wrongOnly: z.boolean().optional(),
    limit: z.number().int().min(1).max(200).optional(),
    offset: z.number().int().min(0).optional(),
  }),
  createDeck: z.object({
    name: z.string().trim().min(1).max(64),
    description: z.string().trim().max(256),
  }),
  deleteDeck: z.number().int().positive(),
  addWord: z.object({
    deckId: z.number().int().positive(),
    input: WORD_INPUT,
  }),
  updateWord: z.object({
    id: z.number().int().positive(),
    input: WORD_INPUT,
  }),
  deleteWord: z.number().int().positive(),
  checkCrossDeckDuplicates: z.object({
    words: z.array(z.string().trim().min(1).max(64)).min(1).max(500),
    excludeDeckId: z.number().int().positive().nullable().optional(),
  }),
  importWords: z.object({
    deckId: z.number().int().positive().nullable(),
    newDeckName: z.string().trim().max(64).nullable(),
    text: z.string().min(1).max(500000),
    format: IMPORT_FORMAT,
  }),
  /** 批量粘贴自动匹配预览（Issue #97）：500 词上限，单行文本不设过小上限 */
  matchPastedWords: z.object({
    deckId: z.number().int().positive().nullable(),
    text: z.string().min(1).max(200000),
  }),
  /** Anki .apkg 导入预览（Issue #140）：base64 文件内容（5MB 文件约 6.7M 字符，留余量）+ 可选的用户确认映射 */
  parseApkg: z.object({
    deckId: z.number().int().positive().nullable(),
    dataBase64: z.string().min(1).max(10000000),
    mapping: z
      .object({
        wordField: z.string().trim().min(1).max(64),
        meaningField: z.string().trim().min(1).max(64),
        exampleField: z.string().trim().max(64).nullable(),
      })
      .optional()
      .nullable(),
  }),
  /** AI 例句生成（Issue #137）：一次请求最多 20 词（一个 AI 调用），客户端按 chunk 顺序调 */
  generateExamples: z.object({
    items: z
      .array(
        z.object({
          word: z.string().trim().min(1).max(64),
          meaning: z.string().trim().min(1).max(256),
        }),
      )
      .min(1)
      .max(20),
  }),
  /** 内置词表后台预生成（Issue #137）：管理员一次最多处理 500 个未缓存词 */
  pregenerateBuiltinExamples: z.number().int().min(1).max(500).optional(),
  exportDeck: z.object({
    deckId: z.number().int().positive(),
    format: IMPORT_FORMAT,
  }),
  shareDeck: z.object({
    deckId: z.number().int().positive(),
  }),
  login: z.object({
    username: z.string().trim().min(1).max(20),
    password: z.string().min(1).max(64),
  }),
  register: z.object({
    username: z.string().trim().min(2).max(20),
    password: z.string().min(8).max(64),
  }),
  adminCreateUser: z.object({
    // Issue #22：初始密码由服务端随机生成，不再接受管理员自填
    username: z.string().trim().min(2).max(20),
  }),
  changePassword: z.object({
    currentPassword: z.string().min(1).max(64),
    newPassword: z.string().min(8).max(64),
  }),
  adminResetPassword: z.object({
    userId: z.number().int().positive(),
    password: z.string().min(8).max(64),
  }),
  adminDeleteUser: z.number().int().positive(),
  confirmAdminPassword: z.object({
    password: z.string().min(1).max(64),
  }),
  // ---------- 书屿 ----------
  readingSlot: z.enum(["deep", "broad", "news"]),
  saveProgress: z.object({
    deliveryId: z.number().int().positive(),
    paragraphIndex: z.number().int().min(0).max(500),
    addSeconds: z.number().int().min(0).max(30),
  }),
  finishArticle: z.number().int().positive(),
  saveHighlight: z.object({
    articleId: z.number().int().positive(),
    paragraphIndex: z.number().int().min(0).max(500),
    startOffset: z.number().int().min(0).max(5000),
    endOffset: z.number().int().min(1).max(5001),
    color: z.enum(["sun", "leaf", "ocean"]),
  }),
  removeHighlight: z.number().int().positive(),
  saveNote: z.object({
    articleId: z.number().int().positive(),
    paragraphIndex: z.number().int().min(0).max(500),
    startOffset: z.number().int().min(0).max(5000),
    endOffset: z.number().int().min(0).max(5001),
    quote: z.string().trim().min(1).max(600),
    noteType: z.enum(["expression", "phrase", "grammar", "long_sentence"]),
    content: z.string().trim().max(2000),
    tags: z.array(z.string().trim().min(1).max(24)).max(6),
    aiAnalysis: z.string().max(4000).nullable().optional(),
  }),
  noteFamiliarity: z.object({
    ids: z.array(z.number().int().positive()).min(1).max(100),
    familiarity: z.enum(["unmarked", "familiar", "ok", "forgotten"]),
  }),
  deleteNote: z.number().int().positive(),
  lookupWord: z.string().trim().min(1).max(64),
  // ---------- Word Collector 联动（Issue #115） ----------
  listInbox: z.object({}),
  addInboxWords: z.object({
    words: z.array(z.string().trim().min(1).max(64)).min(1).max(100),
    source: z.string().trim().max(64).optional(),
  }),
  updateInboxWord: z.object({
    id: z.number().int().positive(),
    word: z.string().trim().min(1).max(64),
  }),
  inboxIds: z.object({
    ids: z.array(z.number().int().positive()).min(1).max(500),
  }),
  addToInbox: z.object({
    word: z.string().trim().min(1).max(64),
  }),
  revokeAppDevice: z.number().int().positive(),
  addReadingWord: z.object({
    word: z.string().trim().min(1).max(64),
    meaning: z.string().trim().min(1).max(256),
    phonetic: z.string().trim().max(128).optional(),
    pos: z.string().trim().max(32).optional(),
    example: z.string().trim().max(512).optional(),
    translation: z.string().trim().max(512).optional(),
  }),
  analyzeSentence: z.string().trim().min(1).max(600),
  manualImport: z.object({
    title: z.string().trim().min(1).max(300),
    author: z.string().trim().max(200).optional(),
    url: z.string().trim().max(500).optional(),
    topic: z.string().trim().max(40).optional(),
    text: z.string().min(1).max(200000),
  }),
  ingestSource: z.enum(["conversation", "guardian", "bbc", "news"]),
  // ---------- 用户导入文章（Issue #125） ----------
  // 注意：这里不对 text 设 max(20000)——超限提示由 user-articles.ts 的
  // assertCharLimit 给出精确文案（“上限 20000 字符，当前为 X 字符”）；
  // zod max 会先拦成笼统的“参数校验失败”，违反 #125“超限有明确提示”。
  importUserArticleText: z.object({
    title: z.string().trim().min(1).max(300),
    text: z.string().min(1),
  }),
  importUserArticleUrl: z.string().trim().min(1).max(2000),
  importUserArticleFile: z.object({
    filename: z.string().trim().min(1).max(255),
    title: z.string().trim().min(1).max(300).optional(),
    text: z.string().min(1),
  }),
  // ---------- 书架（Issue #126） ----------
  createBook: z.object({
    title: z.string().trim().min(1).max(300),
    author: z.string().trim().max(200).optional(),
    format: z.enum(["txt", "epub"]),
    content: z.string().min(1).max(14_000_000),
  }),
  // ---------- 管理员推书（Issue #128） ----------
  createSystemBook: z.object({
    title: z.string().trim().min(1).max(300),
    author: z.string().trim().max(200).optional(),
    format: z.enum(["txt", "epub"]),
    content: z.string().min(1).max(14_000_000),
    recommended: z.boolean().optional(),
  }),
  setBookRecommended: z.object({
    bookId: z.number().int().positive(),
    recommended: z.boolean(),
  }),
  saveBookProgress: z.object({
    bookId: z.number().int().positive(),
    chapterIndex: z.number().int().min(0).max(10000),
    paragraphIndex: z.number().int().min(0).max(500),
    addSeconds: z.number().int().min(0).max(30),
  }),
  finishBook: z.number().int().positive(),
  deleteBook: z.number().int().positive(),
  saveBookHighlight: z.object({
    bookId: z.number().int().positive(),
    chapterIndex: z.number().int().min(0).max(10000),
    paragraphIndex: z.number().int().min(0).max(500),
    startOffset: z.number().int().min(0).max(5000),
    endOffset: z.number().int().min(1).max(5001),
    color: z.enum(["sun", "leaf", "ocean"]),
  }),
  removeBookHighlight: z.number().int().positive(),
  saveBookNote: z.object({
    bookId: z.number().int().positive(),
    chapterIndex: z.number().int().min(0).max(10000),
    paragraphIndex: z.number().int().min(0).max(500),
    startOffset: z.number().int().min(0).max(5000),
    endOffset: z.number().int().min(0).max(5001),
    quote: z.string().trim().min(1).max(600),
    noteType: z.enum(["expression", "phrase", "grammar", "long_sentence"]),
    content: z.string().trim().max(2000),
    tags: z.array(z.string().trim().min(1).max(24)).max(6),
    aiAnalysis: z.string().max(4000).nullable().optional(),
  }),
  bookNoteFamiliarity: z.object({
    ids: z.array(z.number().int().positive()).min(1).max(100),
    familiarity: z.enum(["unmarked", "familiar", "ok", "forgotten"]),
  }),
  deleteBookNote: z.number().int().positive(),
  selfAssess: z.object({
    wordId: z.number().int().positive(),
    grade: z.enum(["familiar", "ok", "forgotten"]),
  }),
  // 熟悉程度选择（Issue #98）：与 selfAssess 的 SelfGrade 是两套语义，
  // familiar 在这里是硬退出（known=true），不是熟练度 +15 的自评加分
  setFamiliarity: z.object({
    wordId: z.number().int().positive(),
    familiarity: z.enum(["familiar", "ok", "stranger"]),
  }),
  restoreKnownWord: z.number().int().positive(),
  restoreBuiltinDeck: z.string().trim().min(1).max(40),
};

export const gameSchemas = {
  startExploration: z.object({
    regionKey: z.string().trim().min(1).max(32),
    useTea: z.boolean(),
  }),
  resolveEvent: z.object({
    eventKey: z.string().trim().min(1).max(128),
    questionIndex: z.number().int().min(0).max(99),
    answer: z.string().trim().min(1).max(128),
    responseMs: z.number().int().min(0).max(600000),
  }),
  finishExploration: z.number().int().positive(),
  claimQuest: z.string().trim().min(1).max(64),
  buyItem: z.string().trim().min(1).max(64),
  getGarden: z.enum(["all", "seed", "sprout", "sapling", "tree", "bloom"]),
  /** #169 C-11：花园列表分页参数（服务端校验，limit 上限 200） */
  getGardenPage: z.object({
    limit: z.number().int().min(1).max(200).optional(),
    offset: z.number().int().min(0).optional(),
    q: z.string().trim().max(50).optional(),
  }),
};

export type SchemaKey = keyof typeof schemas;
export type GameSchemaKey = keyof typeof gameSchemas;

function isKnownError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const msg = e.message;
  return (
    msg.includes("未知的建筑类型") ||
    msg.includes("金币不足") ||
    msg.includes("尚未解锁") ||
    msg.includes("已达到最高等级") ||
    msg.includes("该位置不可建造") ||
    msg.includes("词库名称") ||
    msg.includes("词库单词不足") ||
    msg.includes("用户名或密码错误") ||
    msg.includes("需要管理员权限") ||
    // Issue #115：应用令牌 / 设备 / 采集箱的业务错误原样透传
    msg.includes("已绑定 5 台设备") ||
    msg.includes("应用令牌无效") ||
    msg.includes("设备不存在") ||
    msg.includes("单词不存在") ||
    msg.includes("采集请求过于频繁") ||
    msg.includes("未登录") ||
    // #22：须改密拦截要原样透传，客户端据此跳改密页
    msg.includes("请先修改初始密码") ||
    msg.includes("当前密码不正确") ||
    msg.includes("新密码不能与当前密码相同") ||
    // #3：鉴权与限流错误要原样透传，客户端据此区分 401/429 做处理
    msg.includes("请求过于频繁") ||
    msg.includes("今日 AI 解析次数已用完") ||
    // #9：登录限流错误同样透传，否则登录页永远只显示通用文案
    msg.includes("登录失败次数过多") ||
    // #161：二次确认限流错误同样透传，否则二次验证页永远只显示通用文案
    msg.includes("二次确认失败次数过多") ||
    // #162：注册限流错误同样透传，注册页据此提示用户 1 小时后再试
    msg.includes("注册过于频繁") ||
    msg.includes("单词已存在") ||
    msg.includes("未找到") ||
    // #140：Anki .apkg 导入/导出的业务错误原样透传，否则用户分不清文件损坏 / 超限 / 映射问题
    msg.includes("不是有效的 .apkg") ||
    msg.includes("文件过大") ||
    msg.includes("zip 条目过大") ||
    msg.includes("zip 解压后体积过大") ||
    msg.includes("文件内容") ||
    msg.includes("映射字段") ||
    msg.includes("无法确定字段映射") ||
    msg.includes("词库是空的") ||
    msg.includes("这个词包里没有笔记") ||
    msg.includes("新版 Anki") ||
    msg.includes("暂不支持") ||
    // #105：薄弱词精确复习 0 个可复习时的友好错误，原样透传给用户
    msg.includes("攻克休整期") ||
    msg.includes("还没有薄弱词") ||
    msg.includes("已回答过") ||
    msg.includes("会话已结束") ||
    msg.includes("探索已结束") ||
    // #154 后续：保卫战波次数据变化的可重试错误，原样透传给用户
    msg.includes("波次数据已变化") ||
    msg.includes("已领取") ||
    msg.includes("任务尚未完成") ||
    msg.includes("无可用") ||
    msg.includes("格式无效") ||
    msg.includes("请输入") ||
    msg.includes("不能为空") ||
    msg.includes("重复") ||
    // 书屿
    msg.includes("背包") ||
    msg.includes("位置已有") ||
    msg.includes("这个位置上") ||
    msg.includes("不能拆除") ||
    msg.includes("阅读") ||
    msg.includes("文章") ||
    msg.includes("书籍") ||
    msg.includes("章节") ||
    msg.includes("本书") ||
    msg.includes("文本") ||
    msg.includes("EPUB") ||
    msg.includes("选区") ||
    msg.includes("摘录") ||
    msg.includes("释义") ||
    msg.includes("热点") ||
    msg.includes("AI") ||
    msg.includes("词典") ||
    msg.includes("笔记")
  );
}

export function sanitizeError(e: unknown): string {
  if (e instanceof z.ZodError) {
    const first = e.issues[0];
    return `参数校验失败：${first.path.join(".")} ${first.message}`;
  }
  if (e instanceof Error && isKnownError(e)) {
    return e.message;
  }
  return "操作失败，请稍后重试";
}
