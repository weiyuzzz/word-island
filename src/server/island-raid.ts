import { db } from "@/db";
import { islandRaids, players, wordProgress, words } from "@/db/schema";
import { initialProgress, initialWeightState } from "@/lib/game/srs";
import { dateKey, shuffle } from "@/lib/utils";
import { and, asc, eq, isNull, or, sql } from "drizzle-orm";
import type { RaidSummary, RaidWave } from "@/lib/types";
import { bumpDaily, ensureSeeded, lockPlayer } from "./player";
import { currentUserId } from "./session";
import { assertLegacyGameWritable, legacyGameArchived } from "./legacy-game";

/**
 * 岛屿保卫战：每天第一次上岛时惰性刷出一波怪物潮（6 波），
 * 用词题击退怪物——答对怪物后退，答错扣一颗心； hearts 用完则岛屿失守。
 */

const WAVES = 6;
const WAVE_COINS = 15;
const WIN_BONUS = { coins: 60, xp: 40 } as const;
const MONSTERS = ["👾", "👹", "👻", "🐙", "🦑", "🦇"];

/**
 * 词库为空（#169 C-8）：预期失败——用户还没学过任何词，刷不出怪物潮。
 * ensureTodayRaid 遇到它返回 null（岛屿页当作“今天尚无怪物潮”）；
 * 其他异常（DB 故障等）是非预期失败，必须重新抛出，不能静默吞掉。
 */
export class EmptyWordBankError extends Error {}

async function buildWaves(uid: number): Promise<RaidWave[]> {
  // 优先学习中的词（复习怪物潮最有效），不足时用全部词补
  // #152：已标熟悉（known，Issue #98）的词永久退出怪物潮，两路查询都排除
  // （无进度行 = 未标熟悉，照常入池；与 study.ts createSession 同口径）。
  const learning = await db
    .select({ id: words.id, word: words.word, meaning: words.meaning })
    .from(words)
    .innerJoin(wordProgress, eq(wordProgress.wordId, words.id))
    .where(and(eq(words.userId, uid), sql`${wordProgress.status} in ('learning','review')`, eq(wordProgress.known, false)))
    .orderBy(asc(wordProgress.nextReviewAt))
    .limit(30);
  let pool = learning;
  if (pool.length < 8) {
    const all = await db
      .select({ id: words.id, word: words.word, meaning: words.meaning })
      .from(words)
      .leftJoin(wordProgress, eq(wordProgress.wordId, words.id))
      .where(and(eq(words.userId, uid), or(isNull(wordProgress.id), eq(wordProgress.known, false))))
      .orderBy(sql`random()`)
      .limit(30);
    const seen = new Set(pool.map((p) => p.id));
    pool = [...pool, ...all.filter((a) => !seen.has(a.id))];
  }
  if (pool.length === 0) throw new EmptyWordBankError("词库还是空的，先去学习或导入一些单词再来保卫岛屿");
  const picked = shuffle(pool).slice(0, Math.min(WAVES, pool.length));
  const usedOptions = new Set<string>();
  const waves: RaidWave[] = picked.map((w, i) => {
    const mode: RaidWave["mode"] = i % 2 === 0 ? "en2zh" : "zh2en";
    const correct = mode === "en2zh" ? w.meaning : w.word;
    // 干扰项从词库其他条目取，保证互不重复
    const distractors: string[] = [];
    for (const cand of shuffle(pool)) {
      const val = mode === "en2zh" ? cand.meaning : cand.word;
      if (cand.id === w.id || val === correct || usedOptions.has(val) || distractors.includes(val)) continue;
      distractors.push(val);
      if (distractors.length >= 3) break;
    }
    while (distractors.length < 3) distractors.push(mode === "en2zh" ? `其他释义 ${distractors.length + 1}` : `word${distractors.length + 1}`);
    const options = shuffle([correct, ...distractors]);
    for (const o of options) usedOptions.add(o);
    return {
      wordId: w.id,
      word: w.word,
      meaning: w.meaning,
      mode,
      options,
      correctIndex: options.indexOf(correct),
      monster: MONSTERS[i % MONSTERS.length],
    };
  });
  return waves;
}

async function findTodayRaid(uid: number, day: string) {
  const [row] = await db
    .select()
    .from(islandRaids)
    .where(and(eq(islandRaids.userId, uid), eq(islandRaids.day, day)))
    .orderBy(sql`${islandRaids.id} desc`)
    .limit(1);
  return row ?? null;
}

/** 上岛时惰性确保今日怪物潮存在（胜利/失败后当天不再刷）。
 * 预期失败（词库空）返回 null；非预期失败（DB 异常等）重新抛出，
 * 由 getIsland 转为 raidError 态、岛屿页提示重试（#169 C-8）。 */
export async function ensureTodayRaid(uid: number): Promise<RaidSummary | null> {
  if (legacyGameArchived()) return null;
  await ensureSeeded();
  const day = dateKey();
  const existing = await findTodayRaid(uid, day);
  if (existing) return toSummary(existing);
  try {
    const waves = await buildWaves(uid);
    // #24：(userId, day) 唯一索引兜底并发——两调用同时通过上面的存在检查时，
    // 后插入的一方触发 ON CONFLICT DO NOTHING、returning 为空，重查当日
    // 记录后返回（与先插入的一方同一条记录），不算错误。
    const [row] = await db
      .insert(islandRaids)
      .values({ userId: uid, day, waves, wavesTotal: waves.length, hearts: 3 })
      .onConflictDoNothing({ target: [islandRaids.userId, islandRaids.day] })
      .returning();
    if (row) return toSummary(row);
    const raced = await findTodayRaid(uid, day);
    return raced ? toSummary(raced) : null;
  } catch (e) {
    if (e instanceof EmptyWordBankError) return null;
    console.error("[raid] 生成怪物潮失败", e);
    throw e;
  }
}

function toSummary(r: typeof islandRaids.$inferSelect): RaidSummary {
  return { id: r.id, status: r.status as RaidSummary["status"], wavesTotal: r.wavesTotal, wavesResolved: r.wavesResolved, hearts: r.hearts, maxHearts: r.maxHearts };
}

export interface RaidDetail {
  id: number;
  status: "active" | "won" | "lost";
  wavesTotal: number;
  wavesResolved: number;
  hearts: number;
  maxHearts: number;
  waves: RaidWave[];
}

export async function getRaidDetail(raidId: number): Promise<RaidDetail> {
  const uid = await currentUserId();
  const [raid] = await db.select().from(islandRaids).where(and(eq(islandRaids.id, raidId), eq(islandRaids.userId, uid)));
  if (!raid) throw new Error("怪物潮记录不存在");
  return {
    id: raid.id,
    status: raid.status as RaidDetail["status"],
    wavesTotal: raid.wavesTotal,
    wavesResolved: raid.wavesResolved,
    hearts: raid.hearts,
    maxHearts: raid.maxHearts,
    waves: raid.waves,
  };
}

export interface RaidResolveResult {
  hit: boolean;
  raid: RaidSummary;
  settled: null | { won: boolean; coins: number; xp: number };
}

export async function resolveRaidWave(raidId: number, waveIndex: number, answerIndex: number): Promise<RaidResolveResult> {
  const uid = await currentUserId();
  assertLegacyGameWritable();
  const day = dateKey();
  return db.transaction(async (tx) => {
    // #164 的 nextReviewAt 用事务内时间（与 selfAssess 一致），避免等锁期间时间漂移
    const now = new Date();
    // #154 后续：先无锁读保卫战行取当波次 wordId，再按全局锁顺序加锁——
    // 单词行 → 保卫战行 → 进度行 → 玩家行（与 submitAnswer / resolveEvent /
    // importProgress 一致：恢复第 4 步锁单词行、第 8 步写保卫战行）。
    // 若先锁保卫战行再锁单词行，会与 importProgress 构成锁顺序倒置：
    // 恢复持单词行锁（第 4 步、持有到事务提交）等保卫战行（第 8 步 UPDATE），
    // 保卫战持保卫战行等单词行锁 → 死锁（40P01）。waves 数组在开场后不再
    // 变化（本函数只改 hearts / wavesResolved / coinsEarned / status），
    // peek 到的 wordId 与加锁后重读的同一波次 wordId 一致；下面仍做一次
    // 比对兜底（若备份恢复恰在两者之间改写了本场 waves）， mismatch 时抛
    // 可重试错误而不是补锁——补锁会再次倒置锁顺序（见下）。
    const [peeked] = await tx.select().from(islandRaids).where(and(eq(islandRaids.id, raidId), eq(islandRaids.userId, uid)));
    if (!peeked) throw new Error("怪物潮记录不存在");
    const peekedWave = peeked.waves[waveIndex];
    if (!peekedWave) throw new Error("波次数据异常");
    const [peekedWord] = await tx.select({ id: words.id }).from(words).where(and(eq(words.id, peekedWave.wordId), eq(words.userId, uid))).for("update");
    if (!peekedWord) throw new Error("单词已被删除");
    const [raid] = await tx.select().from(islandRaids).where(and(eq(islandRaids.id, raidId), eq(islandRaids.userId, uid))).for("update");
    if (!raid) throw new Error("怪物潮记录不存在");
    if (raid.status !== "active") throw new Error("这场怪物潮已经结束了");
    if (waveIndex !== raid.wavesResolved) throw new Error("答题进度不同步，请刷新");
    const wave = raid.waves[waveIndex];
    if (!wave) throw new Error("波次数据异常");
    // 极端兜底：peek 与加锁之间若备份恢复改写了本场 waves、当波次单词变了，
    // 不能再补锁新单词行——此时已持有保卫战行锁，再锁单词行会倒置锁顺序
    // （单词行 → 保卫战行），与持新单词行锁的恢复事务构成死锁（40P01）。
    // 改为抛可重试错误：客户端已按 toast 展示并让用户重试（raid-modal.tsx），
    // 重试会重新 peek 最新 waves、先锁正确单词行再锁保卫战行。
    if (wave.wordId !== peekedWave.wordId) {
      throw new Error("波次数据已变化，请重试");
    }
    const hit = answerIndex === wave.correctIndex;
    // #38：保卫战答错的词进入错词池（wrongCount+1），与学习会话共用同一错词池
    // （wrongCount > 0 的词即进入错题复习与 countDue 统计，但 #153 后攻克休整期
    // 的词不计入 countDue、抽样也抽不到，到期后才重新计入）；
    // 只记入池，不改动 SRS 熟练度/间隔等其他字段。无进度行时新建一行。
    // #61 返工：入池同步维护权重（#60 模型错误侧，与 srs.applyWeightError 同口径）：
    // 首次出错 w=1.0，此后 w×1.5（上限 3.0），s、k 清零；
    // 熟练度/streak/lapses 不动。
    // #164（Zephyr 2026-12-09 裁决 A）：保卫战答错也算“攻克后答错”——
    // 已攻克词撤销攻克（conquered=false、w=0.5、间隔回 1 天），与
    // srs.applyConquestRevoke 同口径（此处用 SQL 字面量）；#61 的
    // “conquered 一律不动”例外已废除。
    // SQL 的 CASE 按更新前 wrongCount 判断首错——UPDATE 的 SET 表达式均取旧行值。
    // #152：陈旧怪物潮里残留的已知词——答错不进错词池（见下），答对也不拿
    // 波次金币（WAVE_COINS）；胜利奖励 WIN_BONUS 是整场保卫战结算账本，
    // 不动（能打到胜利必有未知词，buildWaves 已排除已知词）。
    // 进度行先读一次，两条分支共用（for update 行锁）。单词行已在上面按
    // 全局锁顺序（单词行 → 保卫战行 → 进度行 → 玩家行）锁住——无进度行时
    // 进度行 FOR UPDATE 无行可锁，单词行锁才是串行化首写插入竞态的关键。
    const [existing] = await tx
      .select()
      .from(wordProgress)
      .where(and(eq(wordProgress.wordId, wave.wordId), eq(wordProgress.userId, uid)))
      .for("update");
    const waveKnown = existing?.known === true;
    // #164：已攻克词答错即撤销攻克（见下 onConflictDoUpdate）
    const wasConquered = existing?.conquered === true;
    if (!hit) {
      if (!waveKnown) {
        const init = initialProgress();
        const wInit = initialWeightState();
        await tx
          .insert(wordProgress)
          .values({
            userId: uid,
            wordId: wave.wordId,
            status: init.status,
            proficiency: init.proficiency,
            streak: init.streak,
            correctCount: init.correctCount,
            wrongCount: 1,
            weight: wInit.weight,
            spellStreak: wInit.spellStreak,
            reviewStreak: wInit.reviewStreak,
            lapses: init.lapses,
            intervalMinutes: init.intervalMinutes,
            lastReviewedAt: null,
            nextReviewAt: null,
          })
          .onConflictDoUpdate({
            target: wordProgress.wordId,
            set: {
              wrongCount: sql`${wordProgress.wrongCount} + 1`,
              // #164：已攻克词答错按攻克后答错处理，w=0.5（不是 ×1.5）；未攻克词仍按 #61 口径
              weight: wasConquered ? 0.5 : sql`case when ${wordProgress.wrongCount} = 0 then 1.0 else least(3.0, ${wordProgress.weight} * 1.5) end`,
              spellStreak: 0,
              reviewStreak: 0,
              ...(wasConquered ? { conquered: false, intervalMinutes: 24 * 60, nextReviewAt: new Date(now.getTime() + 24 * 60 * 60_000) } : {}),
            },
          });
      }
    }
    const hearts = hit ? raid.hearts : raid.hearts - 1;
    const wavesResolved = raid.wavesResolved + 1;
    const coinsEarned = raid.coinsEarned + (hit && !waveKnown ? WAVE_COINS : 0);
    let status: "active" | "won" | "lost" = "active";
    let settled: RaidResolveResult["settled"] = null;
    if (hearts <= 0) status = "lost";
    else if (wavesResolved >= raid.wavesTotal) status = "won";
    if (status !== "active") {
      // 结算：波次金币 + 胜利奖励一次性入账
      const totalCoins = coinsEarned + (status === "won" ? WIN_BONUS.coins : 0);
      const totalXp = status === "won" ? WIN_BONUS.xp : 0;
      const player = await lockPlayer(tx, uid);
      await tx.update(players).set({ coins: player.coins + totalCoins, xp: player.xp + totalXp }).where(eq(players.id, player.id));
      await bumpDaily(tx, uid, day, { coinsEarned: totalCoins, xpEarned: totalXp });
      settled = { won: status === "won", coins: totalCoins, xp: totalXp };
      await tx
        .update(islandRaids)
        .set({ status, hearts, wavesResolved, coinsEarned, finishedAt: new Date() })
        .where(eq(islandRaids.id, raidId));
      const [updated] = await tx.select().from(islandRaids).where(eq(islandRaids.id, raidId));
      return { hit, raid: toSummary(updated), settled };
    }
    await tx.update(islandRaids).set({ hearts, wavesResolved, coinsEarned }).where(eq(islandRaids.id, raidId));
    const [updated] = await tx.select().from(islandRaids).where(eq(islandRaids.id, raidId));
    return { hit, raid: toSummary(updated), settled };
  });
}
