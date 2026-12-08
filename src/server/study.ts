import { SESSION_SIZE_MAX } from "@/lib/game/economy";
import { db } from "@/db";
import { decks, players, reviewLogs, studySessions, wordProgress, words } from "@/db/schema";
import { and, asc, eq, gt, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import { answerReward, levelFromXp, sessionBonus } from "@/lib/game/economy";
import { applyConquestRevoke, applyReview, applyWeightError, applyWeightReview, chooseMode, gradeAnswer, initialProgress, initialWeightState, INTERVAL_LADDER_MINUTES, MASTERED_MIN_INTERVAL, resolveStatus, type ProgressState, type WeightState } from "@/lib/game/srs";
import type {
  AnswerResult,
  ClientQuestion,
  ClientSession,
  QuestionRecord,
  QuizMode,
  SessionKind,
  SessionSummary,
  WordDetail,
  WordStatus,
} from "@/lib/types";
import { blankSentence, dateKey, normalizeWord, pickRandom, shuffle } from "@/lib/utils";
import { bumpDaily, ensureSeeded, lockPlayer, nextStreak, snapshot } from "./player";
import { currentUserId } from "./session";
import { getWeakWords, isConqueredResting } from "./dashboard";
import { checkAchievements, getDailyTasks } from "./tasks";

type WordRow = typeof words.$inferSelect;
type ProgressRow = typeof wordProgress.$inferSelect;

function toDetail(w: WordRow): WordDetail {
  return {
    id: w.id,
    deckId: w.deckId,
    word: w.word,
    phonetic: w.phonetic,
    pos: w.pos,
    meaning: w.meaning,
    example: w.example,
    translation: w.translation,
    difficulty: w.difficulty,
  };
}

function toState(p: ProgressRow | undefined): ProgressState {
  if (!p) return initialProgress();
  return {
    status: p.status as WordStatus,
    proficiency: p.proficiency,
    streak: p.streak,
    correctCount: p.correctCount,
    wrongCount: p.wrongCount,
    lapses: p.lapses,
    intervalMinutes: p.intervalMinutes,
    nextReviewAt: p.nextReviewAt,
    lastReviewedAt: p.lastReviewedAt,
  };
}

/** 错词权重与攻克模型状态（Issue #60），与基础 SRS 状态分开存放 */
function toWeight(p: ProgressRow | undefined): WeightState {
  if (!p) return initialWeightState();
  return {
    weight: p.weight,
    spellStreak: p.spellStreak,
    reviewStreak: p.reviewStreak,
    conquered: p.conquered,
    wrongCount: p.wrongCount,
    intervalMinutes: p.intervalMinutes,
    nextReviewAt: p.nextReviewAt,
  };
}

function buildQuestion(word: WordRow, status: WordStatus, pool: WordRow[], forceMode?: QuizMode): QuestionRecord {
  const blank = word.example ? blankSentence(word.word, word.example) : null;
  let mode = forceMode ?? chooseMode(status, Boolean(blank));
  const others = pool.filter((p) => p.id !== word.id);

  const meaningDistractors = Array.from(
    new Map(others.filter((o) => o.meaning !== word.meaning).map((o) => [o.meaning, o])).values(),
  );
  const wordDistractors = Array.from(
    new Map(others.filter((o) => normalizeWord(o.word) !== normalizeWord(word.word)).map((o) => [normalizeWord(o.word), o])).values(),
  );

  if ((mode === "en2zh" && meaningDistractors.length < 3) || ((mode === "zh2en" || mode === "context") && wordDistractors.length < 3)) {
    mode = "spelling";
  }

  if (mode === "en2zh") {
    const options = shuffle([word.meaning, ...pickRandom(meaningDistractors, 3).map((o) => o.meaning)]);
    return { wordId: word.id, mode, options, correct: word.meaning, prompt: null, isNew: status === "new", answered: false, wasCorrect: null };
  }
  if (mode === "zh2en" || mode === "context") {
    const options = shuffle([word.word, ...pickRandom(wordDistractors, 3).map((o) => o.word)]);
    return {
      wordId: word.id,
      mode,
      options,
      correct: word.word,
      prompt: mode === "context" ? blank!.blanked : null,
      isNew: status === "new",
      answered: false,
      wasCorrect: null,
    };
  }
  return { wordId: word.id, mode, options: [], correct: word.word, prompt: blank?.blanked ?? null, isNew: status === "new", answered: false, wasCorrect: null };
}

function toClientQuestion(q: QuestionRecord, w: WordRow, index: number, proficiency: number): ClientQuestion {
  // speakWord 始终带上标准拼写，供所有题型在单词出现时自动朗读；题干是否显示英文仍由各分支决定。
  const base: ClientQuestion = { index, wordId: q.wordId, mode: q.mode, isNew: q.isNew, speakWord: w.word, proficiency };
  switch (q.mode) {
    case "en2zh":
      return { ...base, word: w.word, phonetic: w.phonetic, pos: w.pos, options: q.options };
    case "zh2en":
      return { ...base, meaning: w.meaning, pos: w.pos, options: q.options };
    case "context":
      return { ...base, prompt: q.prompt, meaning: w.meaning, pos: w.pos, options: q.options };
    case "spelling":
      return { ...base, meaning: w.meaning, pos: w.pos, prompt: q.prompt, length: w.word.length, firstLetter: w.word[0] };
    case "dictation":
      // 纯拼写：客户端需要单词本身做逐字母比对（单词反正会朗读出来，不额外泄露答案），
      // meaning / phonetic 只在判错后的复查界面展示
      return { ...base, word: w.word, phonetic: w.phonetic, meaning: w.meaning, length: w.word.length };
    default:
      return base;
  }
}

export interface CreateSessionInput {
  deckId: number | null;
  kind: SessionKind;
  size: number;
}

/**
 * 错词池可抽口径（Issue #153，与 createSession 的 wrong 抽样同一条件）：
 * 只有「已攻克且复查时间在未来」（攻克休整期）的词不可抽；其余答错过的词都可抽：
 * - conquered=false → 可抽（无论 nextReviewAt）
 * - nextReviewAt 为空 → 可抽
 * - nextReviewAt <= now → 已到期，可抽
 * 计数侧（countDue / listDecks / getWords(wrongOnly)）复用同一条件，
 * 避免启动器显示的错题数与实际可抽题数不一致。
 */
export function wrongPoolCondition(now: Date) {
  return or(eq(wordProgress.conquered, false), isNull(wordProgress.nextReviewAt), lte(wordProgress.nextReviewAt, now));
}

export async function createSession(input: CreateSessionInput): Promise<ClientSession> {
  await ensureSeeded();
  const uid = await currentUserId();
  const size = Math.min(SESSION_SIZE_MAX, Math.max(5, Math.round(input.size || 10)));
  const now = new Date();
  const deckFilter = input.deckId ? and(eq(words.deckId, input.deckId), eq(words.userId, uid)) : eq(words.userId, uid);

  let deckName = "全部词库";
  if (input.deckId) {
    const [deck] = await db.select().from(decks).where(and(eq(decks.id, input.deckId), eq(decks.userId, uid)));
    if (!deck) throw new Error("词库不存在");
    deckName = deck.name;
  }

  // Issue #168 A-10：due/fresh 查询按 kind 延迟执行——wrong / weak 模式根本不用
  // 这两条查询，放到分支之后再跑（见下方 if (needsDueFresh)）
  const needsDueFresh =
    input.kind !== "wrong" && input.kind !== "wrong_dictation" && input.kind !== "weak" && input.kind !== "weak_dictation";

  let selected: { w: WordRow; status: WordStatus; proficiency: number }[] = [];
  let due: { w: WordRow; status: WordStatus; proficiency: number }[] = [];
  let fresh: { w: WordRow; status: WordStatus; proficiency: number }[] = [];
  if (needsDueFresh) {
    const dueRows = await db
      .select({ w: words, p: wordProgress })
      .from(words)
      .innerJoin(wordProgress, eq(wordProgress.wordId, words.id))
      .where(and(deckFilter, ne(wordProgress.status, "new"), eq(wordProgress.known, false), lte(wordProgress.nextReviewAt, now)))
      .orderBy(asc(wordProgress.nextReviewAt))
      .limit(size);

    const freshRows = await db
      .select({ w: words, p: wordProgress })
      .from(words)
      .leftJoin(wordProgress, eq(wordProgress.wordId, words.id))
      .where(and(deckFilter, or(isNull(wordProgress.id), and(eq(wordProgress.status, "new"), eq(wordProgress.known, false)))))
      .orderBy(asc(words.difficulty), asc(words.id))
      .limit(size);

    due = dueRows.map((r) => ({ w: r.w, status: r.p.status as WordStatus, proficiency: r.p.proficiency }));
    fresh = freshRows.map((r) => ({ w: r.w, status: "new" as WordStatus, proficiency: r.p?.proficiency ?? 0 }));
  }

  // 错题复习：从答错过（wrongCount > 0）的词里按「权重 w × 随机权重」抽取（Issue #60），
  // 高频错词更容易被抽中，但每次组合都不一样；已攻克且未到复查期的词不参与抽样；
  // 已标熟悉（known，Issue #98）的词永久退出错词池，不参与抽样
  if (input.kind === "wrong" || input.kind === "wrong_dictation") {
    const wrongRows = await db
      .select({ w: words, p: wordProgress })
      .from(words)
      .innerJoin(wordProgress, eq(wordProgress.wordId, words.id))
      .where(
        and(
          deckFilter,
          eq(wordProgress.known, false),
          gt(wordProgress.wrongCount, 0),
          wrongPoolCondition(now),
        ),
      )
      .orderBy(sql`${wordProgress.weight} * random() desc`)
      .limit(size);
    if (wrongRows.length === 0) throw new Error("还没有错题记录：先正常练习，答错的单词会出现在这里。");
    selected = wrongRows.map((r) => ({ w: r.w, status: r.p.status as WordStatus, proficiency: r.p.proficiency }));
  } else if (input.kind === "weak" || input.kind === "weak_dictation") {
    // 薄弱词精确复习（Issue #105）：题目 = 统计页 Top 12 去掉攻克休整词的子集
    //（Issue #168 D-2：同一查询、同一顺序，但会话侧再去掉攻克休整词且不补位，
    // 故不一定是同一组词）；忽略 deckId（Top 12 是全词库的），
    // 一节最多 12 题，不受默认 size=10 截断；0 个可复习时抛友好错误，不回落。
    const weak = await getWeakWords(uid);
    // MF-2：Top 12 为空（全新词库/全是新词）与「全在休整期」是两种情况，
    // 前者没有薄弱词可休整，须先判，否则文案事实错误
    if (weak.length === 0) throw new Error("还没有薄弱词：先正常练习，答错的单词会出现在这里。");
    const eligible = weak.filter((w) => !isConqueredResting(w.conquered, w.nextReviewAt, now));
    if (eligible.length === 0) throw new Error("薄弱词都在攻克休整期，稍后再来");
    deckName = "全部词库";
    const rows = await db
      .select()
      .from(words)
      .where(and(eq(words.userId, uid), inArray(words.id, eligible.map((w) => w.id))));
    const byId = new Map(rows.map((r) => [r.id, r]));
    selected = eligible
      .map((w) => {
        const row = byId.get(w.id);
        return row ? { w: row, status: w.status, proficiency: w.proficiency } : null;
      })
      .filter((s): s is { w: WordRow; status: WordStatus; proficiency: number } => s !== null);
  } else if (input.kind === "review" || input.kind === "review_dictation") {
    if (due.length === 0) throw new Error("当前没有需要复习的单词，先去学习新词吧！");
    selected = due.slice(0, size);
  } else if (input.kind === "new" || input.kind === "new_dictation") {
    if (fresh.length === 0) throw new Error("这个词库的单词都已经学过了，去复习或导入新词吧！");
    selected = fresh.slice(0, size);
  } else {
    const reviewCount = Math.min(due.length, Math.ceil(size * 0.6));
    const newCount = Math.min(fresh.length, size - reviewCount);
    selected = [...due.slice(0, reviewCount), ...fresh.slice(0, newCount)];
    if (selected.length < size) {
      const extraDue = due.slice(reviewCount, reviewCount + (size - selected.length));
      selected.push(...extraDue);
    }
    if (selected.length < size) {
      const excluded = selected.map((s) => s.w.id);
      const upcoming = await db
        .select({ w: words, p: wordProgress })
        .from(words)
        .innerJoin(wordProgress, eq(wordProgress.wordId, words.id))
        .where(
          and(
            deckFilter,
            ne(wordProgress.status, "new"),
            eq(wordProgress.known, false),
            gt(wordProgress.nextReviewAt, now),
            excluded.length ? sql`${words.id} not in (${sql.join(excluded.map((id) => sql`${id}`), sql`, `)})` : undefined,
          ),
        )
        .orderBy(asc(wordProgress.nextReviewAt))
        .limit(size - selected.length);
      selected.push(...upcoming.map((r) => ({ w: r.w, status: r.p.status as WordStatus, proficiency: r.p.proficiency })));
    }
    if (selected.length === 0) {
      const [cnt] = await db.select({ count: sql<number>`count(*)::int` }).from(words).where(deckFilter);
      throw new Error(cnt?.count ? "所有单词都已学过，而且暂时没有到期的复习，稍后再来吧！" : "词库里还没有单词，先去导入一些吧！");
    }
  }

  // 精确模式（weak / weak_dictation）保持 Top 12 顺序，不打乱；其余模式打乱出题顺序
  if (input.kind !== "weak" && input.kind !== "weak_dictation") selected = shuffle(selected);

  // 干扰项只从当前用户自己的词库中取，避免跨账号泄露
  // Issue #168 A-10：按 id 随机取样——先只对 id 列 ORDER BY random() 取 80 个 id，
  // 再按主键取行，避免每次建会话都对全表行做随机排序
  const poolIds = await db.select({ id: words.id }).from(words).where(eq(words.userId, uid)).orderBy(sql`random()`).limit(80);
  const pool = poolIds.length ? await db.select().from(words).where(inArray(words.id, poolIds.map((r) => r.id))) : [];

  // 各题型的强制模式：dictation / wrong_dictation / review_dictation / new_dictation / weak_dictation 均为整组纯拼写听写
  const forceModes: (QuizMode | undefined)[] = selected.map(() => {
    if (input.kind === "dictation" || input.kind === "wrong_dictation" || input.kind === "review_dictation" || input.kind === "new_dictation" || input.kind === "weak_dictation") return "dictation";
    return undefined;
  });
  const questions = selected.map((s, i) => buildQuestion(s.w, s.status, pool, forceModes[i]));

  const [session] = await db
    .insert(studySessions)
    .values({ userId: uid, deckId: input.kind === "weak" || input.kind === "weak_dictation" ? null : input.deckId, deckName, kind: input.kind, questions, total: questions.length })
    .returning();

  const wordMap = new Map(selected.map((s) => [s.w.id, s.w]));
  const proficiencyMap = new Map(selected.map((s) => [s.w.id, s.proficiency]));
  return {
    id: session.id,
    kind: input.kind,
    deckName,
    total: questions.length,
    questions: questions.map((q, i) => toClientQuestion(q, wordMap.get(q.wordId)!, i, proficiencyMap.get(q.wordId) ?? 0)),
  };
}

export interface SubmitAnswerInput {
  sessionId: number;
  index: number;
  answer: string;
  responseMs: number;
  usedHint: boolean;
}

function isCorrect(q: QuestionRecord, answer: string): boolean {
  if (q.mode === "en2zh") return answer.trim() === q.correct.trim();
  return normalizeWord(answer) === normalizeWord(q.correct);
}

export async function submitAnswer(input: SubmitAnswerInput): Promise<AnswerResult> {
  const now = new Date();
  const uid = await currentUserId();
  return db.transaction(async (tx) => {
    const [session] = await tx.select().from(studySessions).where(and(eq(studySessions.id, input.sessionId), eq(studySessions.userId, uid))).for("update");
    if (!session) throw new Error("学习会话不存在");
    if (session.finishedAt) throw new Error("该学习会话已结束");
    const q = session.questions[input.index];
    if (!q) throw new Error("题目不存在");
    // #26：单词与进度查询都要按当前用户过滤。题目来自服务端会话快照，正常流程
        // 下 wordId 一定属于当前用户；这里显式校验是纵深防御——伪造会话快照里混入
        // 他人 wordId 时直接失败，不会读到 / 覆盖他人的 wordProgress 行。
    // #154：单词行与进度行都加行锁——同一词并发作答时，先到的事务锁住两行，
    // 后到的事务在读进度前阻塞，读到的是已提交的最新 prev，增量不丢失。
    // 无进度行时单词行锁仍能串行化首答插入竞态（进度行不存在时 FOR UPDATE 无行可锁）。
    // 锁顺序与 resolveEvent 一致（会话/事件行 → 单词行 → 进度行 → 玩家行），防死锁。
    const [word] = await tx.select().from(words).where(and(eq(words.id, q.wordId), eq(words.userId, uid))).for("update");
    if (!word) throw new Error("单词已被删除");
    const [existing] = await tx.select().from(wordProgress).where(and(eq(wordProgress.wordId, q.wordId), eq(wordProgress.userId, uid))).for("update");
    const prev = toState(existing);

    if (q.answered) {
      // 与 exploration.ts 的 resolveEvent 对齐：只取当前用户的玩家档案并加行锁，
      // 不能用无 userId 过滤的 orderBy(id).limit(1)（会返回全库 id 最小的玩家）。
      const player = await lockPlayer(tx, uid);
      // 重复提交不发奖。correct 返回首次作答的存储值（与 DB / 会话统计一致）；
      // 本次重试是否拼对另用 retryCorrect 标明，供客户端展示重试反馈。
      const retryCorrect = isCorrect(q, input.answer);
      return {
        correct: Boolean(q.wasCorrect),
        retryCorrect,
        correctAnswer: q.correct,
        word: toDetail(word),
        reward: { coins: 0, xp: 0, streakBonus: 0 },
        quality: q.wasCorrect ? 2 : 0,
        sessionStreak: session.currentStreak,
        player: snapshot(player),
        leveledUp: false,
        statusBefore: prev.status,
        statusAfter: prev.status,
        proficiency: prev.proficiency,
        nextReviewAt: prev.nextReviewAt?.toISOString() ?? null,
        alreadyAnswered: true,
      };
    }

    const correct = isCorrect(q, input.answer);
    const responseMs = Math.max(0, Math.min(10 * 60_000, Math.round(input.responseMs || 0)));
    // 错题复习是纯练习：不更新 SRS、不发奖、不计入任何统计（权重模型也不推进）
    // 已标熟悉（known，Issue #98）的词同理：陈旧会话里残留的已知词作答也不更新
    // SRS、不发奖、不复活进错词池——known 标志只由 setFamiliarity / 恢复复习改动
    const practiceOnly = session.kind === "wrong" || session.kind === "wrong_dictation" || existing?.known === true;
    const quality = gradeAnswer(correct, q.mode, responseMs, input.usedHint);
    const srsNext = practiceOnly ? prev : applyReview(prev, q.mode, quality, now);
    // 高频错词权重与攻克模型（Issue #60）：只在普通作答会话中推进；
    // 错词池内的词（答错过，或本次答错）按攻克阶梯排期，取代基础 SRS 的间隔
    // Issue #168 A-7：把 quality 传给权重模型，提示/犹豫答对的拼对不计 s
    const weightNext = practiceOnly ? toWeight(existing) : applyWeightReview(toWeight(existing), q.mode, correct, now, quality);
    const inWrongPool = prev.wrongCount > 0 || !correct;
    const next: ProgressState = practiceOnly
      ? prev
      : {
          ...srsNext,
          intervalMinutes: inWrongPool ? weightNext.intervalMinutes : srsNext.intervalMinutes,
          nextReviewAt: inWrongPool ? weightNext.nextReviewAt : srsNext.nextReviewAt,
        };

    if (!practiceOnly) {
      await tx
        .insert(wordProgress)
        .values({
          userId: uid,
          wordId: q.wordId,
          status: next.status,
          proficiency: next.proficiency,
          streak: next.streak,
          correctCount: next.correctCount,
          wrongCount: next.wrongCount,
          lapses: next.lapses,
          intervalMinutes: next.intervalMinutes,
          weight: weightNext.weight,
          spellStreak: weightNext.spellStreak,
          reviewStreak: weightNext.reviewStreak,
          conquered: weightNext.conquered,
          lastReviewedAt: now,
          nextReviewAt: next.nextReviewAt,
          firstLearnedAt: now,
          masteredAt: next.status === "mastered" ? now : null,
        })
        .onConflictDoUpdate({
          target: wordProgress.wordId,
          set: {
            status: next.status,
            proficiency: next.proficiency,
            streak: next.streak,
            correctCount: next.correctCount,
            wrongCount: next.wrongCount,
            lapses: next.lapses,
            intervalMinutes: next.intervalMinutes,
            weight: weightNext.weight,
            spellStreak: weightNext.spellStreak,
            reviewStreak: weightNext.reviewStreak,
            conquered: weightNext.conquered,
            lastReviewedAt: now,
            nextReviewAt: next.nextReviewAt,
            firstLearnedAt: sql`coalesce(${wordProgress.firstLearnedAt}, ${now.toISOString()}::timestamptz)`,
            masteredAt: next.status === "mastered" ? sql`coalesce(${wordProgress.masteredAt}, ${now.toISOString()}::timestamptz)` : null,
          },
        });

      await tx.insert(reviewLogs).values({ userId: uid, wordId: q.wordId, sessionId: session.id, mode: q.mode, correct, quality, responseMs });
    }

    const sessionStreak = correct ? session.currentStreak + 1 : 0;
    const isReview = prev.status === "review" || prev.status === "mastered";
    const reward = practiceOnly ? { coins: 0, xp: 0, streakBonus: 0 } : answerReward({ quality, isNew: q.isNew, isReview, streakAfter: sessionStreak });
    const coinsTotal = reward.coins + reward.streakBonus;

    const questions = session.questions.map((item, i) => (i === input.index ? { ...item, answered: true, wasCorrect: correct } : item));
    await tx
      .update(studySessions)
      .set({
        questions,
        answered: session.answered + 1,
        correct: session.correct + (correct ? 1 : 0),
        currentStreak: sessionStreak,
        bestStreak: Math.max(session.bestStreak, sessionStreak),
        coinsEarned: session.coinsEarned + coinsTotal,
        xpEarned: session.xpEarned + reward.xp,
      })
      .where(eq(studySessions.id, session.id));

    const player = await lockPlayer(tx, uid);
    const today = dateKey(now);

    if (practiceOnly) {
      return {
        correct,
        correctAnswer: q.correct,
        word: toDetail(word),
        reward,
        quality,
        sessionStreak,
        player: snapshot(player),
        leveledUp: false,
        statusBefore: prev.status,
        statusAfter: prev.status,
        proficiency: prev.proficiency,
        nextReviewAt: prev.nextReviewAt?.toISOString() ?? null,
        alreadyAnswered: false,
      };
    }

    const streakInfo = nextStreak(player, today);
    const [updated] = await tx
      .update(players)
      .set({
        coins: player.coins + coinsTotal,
        xp: player.xp + reward.xp,
        totalAnswered: player.totalAnswered + 1,
        totalCorrect: player.totalCorrect + (correct ? 1 : 0),
        streak: streakInfo.streak,
        bestStreak: streakInfo.bestStreak,
        lastStudyDate: today,
      })
      .where(eq(players.id, player.id))
      .returning();

    await bumpDaily(tx, uid, today, {
      newLearned: q.isNew ? 1 : 0,
      reviewed: q.isNew ? 0 : 1,
      correct: correct ? 1 : 0,
      total: 1,
      coinsEarned: coinsTotal,
      xpEarned: reward.xp,
      bestStreak: sessionStreak,
    });

    return {
      correct,
      correctAnswer: q.correct,
      word: toDetail(word),
      reward,
      quality,
      sessionStreak,
      player: snapshot(updated),
      leveledUp: levelFromXp(updated.xp).level > levelFromXp(player.xp).level,
      statusBefore: prev.status,
      statusAfter: next.status,
      proficiency: next.proficiency,
      nextReviewAt: next.nextReviewAt?.toISOString() ?? null,
      alreadyAnswered: false,
    };
  });
}

export async function finishSession(sessionId: number): Promise<SessionSummary> {
  const uid = await currentUserId();
  return db.transaction(async (tx) => {
    const [session] = await tx.select().from(studySessions).where(and(eq(studySessions.id, sessionId), eq(studySessions.userId, uid))).for("update");
    if (!session) throw new Error("学习会话不存在");

    const wrongIds = session.questions.filter((q) => q.answered && q.wasCorrect === false).map((q) => q.wordId);
    const wrongRows = wrongIds.length ? await tx.select({ id: words.id, word: words.word, meaning: words.meaning }).from(words).where(inArray(words.id, wrongIds)) : [];
    const wrongWords = wrongIds.map((id) => wrongRows.find((r) => r.id === id)).filter((r): r is NonNullable<typeof r> => Boolean(r));

    const player = await lockPlayer(tx, uid);
    const today = dateKey();

    if (session.finishedAt) {
      const tasks = await getDailyTasks(tx, uid, player.dailyGoal, today);
      return {
        sessionId: session.id,
        total: session.total,
        answered: session.answered,
        correct: session.correct,
        accuracy: session.answered ? session.correct / session.answered : 0,
        coinsEarned: session.coinsEarned,
        xpEarned: session.xpEarned,
        bonusCoins: session.bonusCoins,
        bonusXp: session.bonusXp,
        bonusReasons: [],
        completed: session.answered >= session.total,
        player: snapshot(player),
        leveledUp: false,
        newAchievements: [],
        wrongWords,
        claimableTasks: tasks.filter((t) => t.claimable),
      };
    }

    // 错题复习结算：不结算完成奖励、不更新玩家数据与每日统计、不触发成就
    // Issue #168 A-8：陈旧会话里残留的已知词——建会话后、答完前被标熟悉的词，
    // 逐题已是 practiceOnly（不发奖、不计统计），结算时若本场全部作答均为
    // known 词，同样不发完成奖励、不计 sessionsCompleted、不触发成就。
    // 判定以结算时刻的 known 为准；任一作答词无进度行或未标熟悉，即按正常结算。
    let practiceOnly = session.kind === "wrong" || session.kind === "wrong_dictation";
    if (!practiceOnly && session.answered > 0) {
      const answeredIds = session.questions.filter((q) => q.answered).map((q) => q.wordId);
      if (answeredIds.length === session.answered) {
        const answeredProgress = await tx
          .select({ wordId: wordProgress.wordId, known: wordProgress.known })
          .from(wordProgress)
          .where(and(eq(wordProgress.userId, uid), inArray(wordProgress.wordId, answeredIds)));
        if (answeredProgress.length === answeredIds.length && answeredProgress.every((r) => r.known)) {
          practiceOnly = true;
        }
      }
    }
    const bonus = practiceOnly ? { coins: 0, xp: 0, reasons: [] as string[] } : sessionBonus({ total: session.total, answered: session.answered, correct: session.correct });
    const completed = session.answered >= session.total;

    await tx
      .update(studySessions)
      .set({
        finishedAt: new Date(),
        bonusCoins: bonus.coins,
        bonusXp: bonus.xp,
        coinsEarned: session.coinsEarned + bonus.coins,
        xpEarned: session.xpEarned + bonus.xp,
      })
      .where(eq(studySessions.id, session.id));

    const levelBefore = levelFromXp(player.xp).level;
    let newAchievements: Awaited<ReturnType<typeof checkAchievements>> = [];
    if (!practiceOnly) {
      if (bonus.coins || bonus.xp) {
        await tx
          .update(players)
          .set({ coins: player.coins + bonus.coins, xp: player.xp + bonus.xp })
          .where(eq(players.id, player.id));
      }
      await bumpDaily(tx, uid, today, { sessionsCompleted: completed ? 1 : 0, coinsEarned: bonus.coins, xpEarned: bonus.xp });

      const perfectSession = completed && session.total >= 10 && session.correct === session.total;
      newAchievements = await checkAchievements(tx, uid, { perfectSession });
    }

    const [finalPlayer] = await tx.select().from(players).where(eq(players.id, player.id));
    const tasks = await getDailyTasks(tx, uid, finalPlayer.dailyGoal, today);

    return {
      sessionId: session.id,
      total: session.total,
      answered: session.answered,
      correct: session.correct,
      accuracy: session.answered ? session.correct / session.answered : 0,
      coinsEarned: session.coinsEarned + bonus.coins,
      xpEarned: session.xpEarned + bonus.xp,
      bonusCoins: bonus.coins,
      bonusXp: bonus.xp,
      bonusReasons: bonus.reasons,
      completed,
      player: snapshot(finalPlayer),
      leveledUp: levelFromXp(finalPlayer.xp).level > levelBefore,
      newAchievements,
      wrongWords,
      claimableTasks: tasks.filter((t) => t.claimable),
    };
  });
}

/**
 * 待复习 / 新词 / 错题计数。
 * Issue #170：增加 weakEligible——统计页 Top 12 去掉攻克休整词后的可复习数，
 * 与 createSession kind=weak 实际开出的题数同一口径（同一查询 getWeakWords、
 * 同一过滤 isConqueredResting），启动器显示的薄弱词数与实际开局一致。
 * weak 是全词库 Top 12（createSession 建 weak 会话时忽略 deckId），
 * 所以 weakEligible 始终是全库计数，不随 deckId 参数变化。
 */
export async function countDue(deckId: number | null = null): Promise<{ due: number; fresh: number; wrong: number; weakEligible: number }> {
  await ensureSeeded();
  const uid = await currentUserId();
  const now = new Date();
  const deckFilter = deckId ? and(eq(words.deckId, deckId), eq(words.userId, uid)) : eq(words.userId, uid);
  const [dueRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(words)
    .innerJoin(wordProgress, eq(wordProgress.wordId, words.id))
    .where(and(deckFilter, ne(wordProgress.status, "new"), eq(wordProgress.known, false), lte(wordProgress.nextReviewAt, new Date())));
  const [freshRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(words)
    .leftJoin(wordProgress, eq(wordProgress.wordId, words.id))
    .where(and(deckFilter, or(isNull(wordProgress.id), and(eq(wordProgress.status, "new"), eq(wordProgress.known, false)))));
  const [wrongRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(words)
    .innerJoin(wordProgress, eq(wordProgress.wordId, words.id))
    // 错题计数与抽样同一口径（Issue #153）：攻克休整期的词不计入
    .where(and(deckFilter, eq(wordProgress.known, false), gt(wordProgress.wrongCount, 0), wrongPoolCondition(now)));
  const weakWords = await getWeakWords(uid);
  const weakEligible = weakWords.filter((w) => !isConqueredResting(w.conquered, w.nextReviewAt, now)).length;
  return { due: dueRow?.count ?? 0, fresh: freshRow?.count ?? 0, wrong: wrongRow?.count ?? 0, weakEligible };
}

export type { QuizMode };

// ---------- 答题后主观反馈：熟悉 / 一般 / 遗忘 ----------

export type SelfGrade = "familiar" | "ok" | "forgotten";

export interface SelfAssessResult {
  status: WordStatus;
  proficiency: number;
  nextReviewAt: string | null;
}

/** 把间隔分钟数定位到阶梯档位 */
function stageForInterval(intervalMinutes: number): number {
  let stage = 0;
  for (let i = 0; i < INTERVAL_LADDER_MINUTES.length; i++) {
    if (INTERVAL_LADDER_MINUTES[i] <= intervalMinutes) stage = i;
  }
  return stage;
}

/**
 * 用户自评调整复习计划（在原有 SRS 结果之上的增量修正）：
 * - familiar 熟悉：熟练度 +15、间隔上移一档（可能提前进入掌握）
 * - ok 一般：维持原有计划不变
 * - forgotten 遗忘：视为一次 lapse——熟练度 -30、间隔回到 10 分钟、状态下调；
 *   同时按 #37 裁决进入错词池（wrongCount+1），与学习会话的错词池共用同一口径。
 * 不选择时什么都不发生，完全保留原有 SRS 结果。
 */
export async function selfAssess(wordId: number, grade: SelfGrade): Promise<SelfAssessResult | null> {
  const uid = await currentUserId();
  return db.transaction(async (tx) => {
    const [p] = await tx
      .select()
      .from(wordProgress)
      .where(and(eq(wordProgress.wordId, wordId), eq(wordProgress.userId, uid)))
      .for("update");
    if (!p) return null;
    // 已标熟悉（known，Issue #98）的词已永久退出复习：自评不再改动它的复习计划，
    // 恢复复习请走统计页（restoreKnownWord），避免两种“熟悉”语义互相覆盖。
    if (p.known) {
      const prev = toState(p);
      return { status: prev.status, proficiency: prev.proficiency, nextReviewAt: prev.nextReviewAt?.toISOString() ?? null };
    }
    const prev = toState(p);
    if (grade === "ok") {
      return { status: prev.status, proficiency: prev.proficiency, nextReviewAt: prev.nextReviewAt?.toISOString() ?? null };
    }
    const now = new Date();
    // #164（Zephyr 2026-12-09 裁决 A）：自评遗忘也算“攻克后答错”——
    // 已攻克词遗忘时撤销攻克（conquered=false、w=0.5、间隔回 1 天），与
    // applyWeightReview 的攻克后答错分支同口径（见 srs.applyConquestRevoke）；
    // 未攻克词仍按 #61 口径只做权重维护（w×1.5、s/k 清零），间隔仍是
    // 自评 lapse 的 10 分钟。#61 的“conquered 一律不动”例外已废除。
    // 注意：helper 返回的 wrongCount（+1）在此有意丢弃——自评的 wrongCount+1
    // 已在下面的 partial 里算过，取 helper 的值会 double-count。
    const weightRevoke = grade === "forgotten" && p.conquered ? applyConquestRevoke(toWeight(p), now) : null;
    const weightErr = grade === "forgotten" && !weightRevoke ? applyWeightError(toWeight(p)) : null;
    let next: ProgressState;
    if (grade === "familiar") {
      const proficiency = Math.min(100, prev.proficiency + 15);
      const streak = prev.streak + 1;
      const stage = Math.min(INTERVAL_LADDER_MINUTES.length - 1, stageForInterval(prev.intervalMinutes) + 1);
      const intervalMinutes = INTERVAL_LADDER_MINUTES[stage];
      const partial = { proficiency, streak, correctCount: prev.correctCount, wrongCount: prev.wrongCount, lapses: prev.lapses, intervalMinutes, nextReviewAt: null, lastReviewedAt: now };
      const status = resolveStatus(prev.status, partial);
      const finalInterval = status === "mastered" ? Math.max(intervalMinutes, MASTERED_MIN_INTERVAL) : intervalMinutes;
      next = { ...partial, status, intervalMinutes: finalInterval, nextReviewAt: new Date(now.getTime() + finalInterval * 60_000) };
    } else {
      const proficiency = Math.max(0, prev.proficiency - 30);
      // #164：已攻克词遗忘时撤销攻克，间隔回 1 天（权重模型口径，错词池内词
      // 以权重模型间隔为准，与 submitAnswer 的合并规则一致）；否则仍是自评
      // lapse 的 10 分钟。
      const intervalMinutes = weightRevoke ? weightRevoke.intervalMinutes : INTERVAL_LADDER_MINUTES[0];
      const partial = {
        proficiency,
        streak: 0,
        correctCount: prev.correctCount,
        // #37：自评“遗忘”进入错词池（wrongCount+1），与答错入池同一口径
        wrongCount: prev.wrongCount + 1,
        lapses: prev.status !== "new" ? prev.lapses + 1 : prev.lapses,
        intervalMinutes,
        nextReviewAt: null,
        lastReviewedAt: now,
      };
      const status = resolveStatus(prev.status, partial);
      next = { ...partial, status, nextReviewAt: weightRevoke?.nextReviewAt ?? new Date(now.getTime() + INTERVAL_LADDER_MINUTES[0] * 60_000) };
    }
    await tx
      .update(wordProgress)
      .set({
        status: next.status,
        proficiency: next.proficiency,
        streak: next.streak,
        correctCount: next.correctCount,
        wrongCount: next.wrongCount,
        lapses: next.lapses,
        intervalMinutes: next.intervalMinutes,
        // #61 返工：仅自评遗忘入池时同步权重（familiar/ok 不动权重字段）；
        // #164：已攻克词遗忘时另行撤销攻克（w=0.5、s/k 清零、conquered=false）
        ...(weightErr ? { weight: weightErr.weight, spellStreak: weightErr.spellStreak, reviewStreak: weightErr.reviewStreak } : {}),
        ...(weightRevoke ? { weight: weightRevoke.weight, spellStreak: weightRevoke.spellStreak, reviewStreak: weightRevoke.reviewStreak, conquered: false } : {}),
        lastReviewedAt: now,
        nextReviewAt: next.nextReviewAt,
        masteredAt: next.status === "mastered" ? sql`coalesce(${wordProgress.masteredAt}, ${now.toISOString()}::timestamptz)` : null,
      })
      .where(eq(wordProgress.id, p.id));
    return { status: next.status, proficiency: next.proficiency, nextReviewAt: next.nextReviewAt?.toISOString() ?? null };
  });
}

// ---------- 熟悉程度选择：熟悉 / 一般 / 陌生（Issue #98） ----------

/**
 * 与 selfAssess 的 SelfGrade familiar/ok/forgotten 是两套语义，不要混用：
 * - SelfGrade familiar（答题后自评）：熟练度 +15、间隔上移一档的“加分”，词仍在复习队列里。
 * - 本函数的 familiar（熟悉程度选择）：硬退出——wordProgress.known=true，词永久退出
 *   全部复习队列（复习抽样、错词池、待复习计数，见 createSession / countDue），
 *   且不碰熟练度、间隔、权重与攻克模型字段（#60 模型原样不动）。
 * - ok / stranger：明确留在队列——仅把 known 复位为 false，不另外持久化区分
 *   “一般”和“陌生”（两者对复习计划的影响相同：继续按计划复习）。
 * 新词（无进度行）标熟悉时会新建一行 status="new"、known=true 的进度；
 * ok / stranger 对无进度行的词是 no-op。
 */
export type WordFamiliarity = "familiar" | "ok" | "stranger";

export async function setFamiliarity(wordId: number, familiarity: WordFamiliarity): Promise<{ known: boolean }> {
  const uid = await currentUserId();
  return db.transaction(async (tx) => {
    // #154 后续：单词行也加行锁（锁顺序与 submitAnswer 一致：单词行 → 进度行）。
    // 无进度行时进度行 FOR UPDATE 无行可锁，单词行锁才是串行化首标插入竞态的
    // 关键——否则两路并发都读到“无行”、都走裸 insert，第二路撞 wordId 唯一键报 23505。
    const [word] = await tx.select().from(words).where(and(eq(words.id, wordId), eq(words.userId, uid))).for("update");
    if (!word) throw new Error("单词已被删除");
    const [existing] = await tx
      .select()
      .from(wordProgress)
      .where(and(eq(wordProgress.wordId, wordId), eq(wordProgress.userId, uid)))
      .for("update");
    if (familiarity === "familiar") {
      if (existing) {
        await tx.update(wordProgress).set({ known: true }).where(eq(wordProgress.id, existing.id));
      } else {
        // 纵深防御：所有写进度行的路径现都先锁单词行，冲突已基本不可达；
        // 但 onConflictDoUpdate 让万一仍有交错时语义与 insert 完全一致
        // （只置 known=true），不再抛 23505。
        await tx
          .insert(wordProgress)
          .values({ userId: uid, wordId, known: true })
          .onConflictDoUpdate({ target: wordProgress.wordId, set: { known: true } });
      }
      return { known: true };
    }
    if (existing?.known) {
      await tx.update(wordProgress).set({ known: false }).where(eq(wordProgress.id, existing.id));
    }
    return { known: false };
  });
}

/**
 * 统计页“恢复复习”（Issue #98 可反悔）：只把 known 复位为 false，
 * 熟练度、间隔、权重与攻克状态原样保留，词按原有 nextReviewAt 回到队列
 * （已过期则立即待复习；新词回到新词队列）。无进度行或未标熟悉时返回 false。
 */
export async function restoreKnownWord(wordId: number): Promise<boolean> {
  const uid = await currentUserId();
  return db.transaction(async (tx) => {
    // #154 后续：先锁单词行再锁进度行（锁顺序与 submitAnswer / setFamiliarity
    // 一致），与并发的作答/标熟悉/备份恢复串行化；行不存在时读空、不影响返回 false。
    await tx.select({ id: words.id }).from(words).where(and(eq(words.id, wordId), eq(words.userId, uid))).for("update");
    const [p] = await tx
      .select()
      .from(wordProgress)
      .where(and(eq(wordProgress.wordId, wordId), eq(wordProgress.userId, uid)))
      .for("update");
    if (!p || !p.known) return false;
    // 极少数行的 nextReviewAt 为空（如只建行未答题）且状态非 new：给一个立即到期的
    // 时间点，避免恢复后永远排不上复习；正常行（nextReviewAt 已有值）原样保留。
    const nextReviewAt = p.status !== "new" && !p.nextReviewAt ? new Date() : p.nextReviewAt;
    await tx.update(wordProgress).set({ known: false, nextReviewAt }).where(eq(wordProgress.id, p.id));
    return true;
  });
}
