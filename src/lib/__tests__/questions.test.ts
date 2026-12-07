import { describe, expect, it } from "vitest";
import { ATTACK, availableModes, buildChallenge, isCorrectAnswer, wordForms } from "../game/questions";
import { relationsFor, WORD_RELATIONS } from "@/data/relations";
import { normalizeWord } from "@/lib/utils";

/** 确定性伪随机数（LCG），供多种子循环复现用 */
function seededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function mkWord(id: number, word: string) {
  return { id, word, phonetic: "", pos: "v.", meaning: `${word}释义`, example: "", translation: "" };
}

/** 同义词/反义词重叠最严重的词池：crucial 与 significant、fundamental 共享反义词 */
const richPool = [
  mkWord(11, "crucial"),
  mkWord(12, "significant"),
  mkWord(13, "fundamental"),
  mkWord(14, "prominent"),
  mkWord(15, "abandon"),
  mkWord(16, "acquire"),
];

const word = {
  id: 1,
  word: "prohibit",
  phonetic: "/prəˈhɪbɪt/",
  pos: "v.",
  meaning: "禁止",
  example: "Smoking is prohibited in all public buildings.",
  translation: "所有公共建筑内禁止吸烟。",
};

const pool = [
  word,
  { id: 2, word: "ban", phonetic: "", pos: "v.", meaning: "禁令", example: "There is a ban on smoking.", translation: "" },
  { id: 3, word: "allow", phonetic: "", pos: "v.", meaning: "允许", example: "They allow pets here.", translation: "" },
  { id: 4, word: "permit", phonetic: "", pos: "v.", meaning: "许可证", example: "You need a permit.", translation: "" },
];

describe("探索题型构建器", () => {
  it("每种攻击方式都有伤害定义", () => {
    expect(ATTACK.spelling.damage).toBeGreaterThan(ATTACK.en2zh.damage);
    expect(ATTACK.synonym.label).toBe("技能攻击");
  });

  it("句型变化包含常见词形", () => {
    const forms = wordForms("prohibit");
    expect(forms).toContain("prohibited");
    expect(forms).toContain("prohibiting");
    expect(wordForms("carry")).toContain("carries");
  });

  it("句子构建使用句中真实出现的词形，干扰项不与答案重复", () => {
    const q = buildChallenge("sentence", word, pool, "review", () => 0);
    expect(q.correct).toBe("prohibited");
    expect(q.prompt).toContain("______");
    expect(q.options).toHaveLength(4);
    expect(new Set(q.options.map((o) => o.toLowerCase())).size).toBe(4);
  });

  it("同义词与反义词题型使用关系表", () => {
    expect(relationsFor("prohibit")?.synonyms).toContain("ban");
    // 旧 4 词池里其他词都没有关系表条目，修后干扰项不足会正确降级为拼写题，
    // 故这里用重叠词池验证同义词/反义词题仍能出 4 选项。
    const rich = [word, mkWord(11, "crucial"), mkWord(12, "significant"), mkWord(13, "fundamental"), mkWord(14, "prominent")];
    const syn = buildChallenge("synonym", word, rich, "review", () => 0);
    expect(syn.mode).toBe("synonym");
    expect(syn.options).toHaveLength(4);
    expect(relationsFor("prohibit")!.synonyms).toContain(syn.correct);
    const ant = buildChallenge("antonym", word, rich, "review", () => 0);
    expect(ant.mode).toBe("antonym");
    expect(ant.options).toHaveLength(4);
    expect(relationsFor("prohibit")!.antonyms).toContain(ant.correct);
  });

  it("听音辨词只给释义选项，语境题挖空", () => {
    const listen = buildChallenge("listen", word, pool, "review", () => 0);
    expect(listen.options).toContain("禁止");
    expect(listen.options.every((o) => o === "禁止" || o !== word.word)).toBe(true);
    const ctx = buildChallenge("context", word, pool, "review", () => 0);
    expect(ctx.prompt).toContain("______");
    expect(ctx.options).toContain("prohibit");
  });

  it("判分区分大小写与空格", () => {
    expect(isCorrectAnswer("spelling", "prohibit", " Prohibit ")).toBe(true);
    expect(isCorrectAnswer("en2zh", "禁止", "允许")).toBe(false);
    expect(isCorrectAnswer("synonym", "ban", "Ban")).toBe(true);
  });

  it("可用题型包含基础题型并随词料扩展", () => {
    const modes = availableModes(word, true);
    expect(modes).toContain("en2zh");
    expect(modes).toContain("zh2en");
    expect(modes).toContain("sentence");
    expect(modes).toContain("synonym");
  });

  // #7：同义词题干扰项不得含本词反义词，也不得含本词的其他同义词
  // （后者与 #62 同类：一题多正确答案。crucial 的同义词 essential
  // 也是 fundamental 的同义词，旧代码会把它抽为干扰项。）
  it("#7 同义词题干扰项不含本词反义词与其他同义词", () => {
    const crucial = mkWord(11, "crucial");
    const synonyms = relationsFor("crucial")!.synonyms.map(normalizeWord);
    const antonyms = relationsFor("crucial")!.antonyms!.map(normalizeWord);
    for (let seed = 0; seed < 20; seed++) {
      const q = buildChallenge("synonym", crucial, richPool, "review", seededRng(seed));
      expect(q.mode).toBe("synonym");
      expect(q.options).toHaveLength(4);
      expect(synonyms).toContain(normalizeWord(q.correct));
      for (const opt of q.options) {
        expect(antonyms).not.toContain(normalizeWord(opt));
        if (normalizeWord(opt) !== normalizeWord(q.correct)) {
          expect(synonyms).not.toContain(normalizeWord(opt));
        }
      }
    }
  });

  // #151：反义词题干扰项不得含本词的同义词（#7 的镜像缺陷）
  // enhance 的同义词 improve 正是 deteriorate 的反义词，旧代码会把它抽为干扰项；
  // maintain 的同义词 keep 也是 abandon / eliminate 的反义词。
  // 小词池 + 多种子：每种子 improve/keep 被抽中的概率 3/4、3/5，20 种子下旧代码必现。
  it("#151 反义词题干扰项不含本词同义词", () => {
    const collisionPools: Array<{ target: string; synonyms: string[] }> = [
      {
        target: "enhance",
        synonyms: ["improve", "boost", "strengthen"],
      },
      {
        target: "maintain",
        synonyms: ["keep", "preserve", "sustain"],
      },
    ];
    const extra = [
      mkWord(31, "deteriorate"),
      mkWord(32, "abandon"),
      mkWord(33, "eliminate"),
      mkWord(34, "allocate"),
      mkWord(35, "compile"),
    ];
    for (const { target, synonyms } of collisionPools) {
      const targetWord = mkWord(30, target);
      const pool = [targetWord, ...extra];
      const synNorm = synonyms.map(normalizeWord);
      expect(relationsFor(target)?.synonyms.map(normalizeWord).sort()).toEqual([...synNorm].sort());
      for (let seed = 0; seed < 20; seed++) {
        const q = buildChallenge("antonym", targetWord, pool, "review", seededRng(seed));
        expect(q.mode).toBe("antonym");
        expect(q.options).toHaveLength(4);
        expect(relationsFor(target)!.antonyms!.map(normalizeWord)).toContain(normalizeWord(q.correct));
        for (const opt of q.options) {
          if (normalizeWord(opt) !== normalizeWord(q.correct)) {
            expect(synNorm).not.toContain(normalizeWord(opt));
          }
        }
      }
    }
  });

  // #62：反义词题干扰项不得含本词的另一反义词
  // （crucial 目标 minor 时，trivial 同样是 crucial 的正确反义词。）
  it("#62 反义词题干扰项不含本词的另一反义词", () => {
    const crucial = mkWord(11, "crucial");
    const antonyms = relationsFor("crucial")!.antonyms!.map(normalizeWord);
    for (let seed = 0; seed < 20; seed++) {
      const q = buildChallenge("antonym", crucial, richPool, "review", seededRng(seed));
      expect(q.mode).toBe("antonym");
      expect(q.options).toHaveLength(4);
      expect(antonyms).toContain(normalizeWord(q.correct));
      for (const opt of q.options) {
        if (normalizeWord(opt) !== normalizeWord(q.correct)) {
          expect(antonyms).not.toContain(normalizeWord(opt));
        }
      }
    }
  });

  // #7/#62/#151 验收：关系表 98 词条全表遍历，同义词/反义词题均无多正确答案，
  // 且反义词题干扰项不含本词同义词
  it("#7/#62 全表遍历：98 词条的同义词与反义词题均无多正确答案", () => {
    const allWords = Object.keys(WORD_RELATIONS).map((w, i) => mkWord(i + 1, w));
    for (const [w, rel] of Object.entries(WORD_RELATIONS)) {
      const wordLike = allWords.find((x) => x.word === w)!;
      const synonyms = rel.synonyms.map(normalizeWord);
      const antonyms = (rel.antonyms ?? []).map(normalizeWord);
      for (let seed = 0; seed < 5; seed++) {
        const syn = buildChallenge("synonym", wordLike, allWords, "review", seededRng(seed));
        if (syn.mode === "spelling") continue; // 干扰项不足时降级，跳过
        expect(syn.options).toHaveLength(4);
        for (const opt of syn.options) {
          expect(antonyms).not.toContain(normalizeWord(opt));
          if (normalizeWord(opt) !== normalizeWord(syn.correct)) {
            expect(synonyms).not.toContain(normalizeWord(opt));
          }
        }
        if (antonyms.length === 0) continue;
        const ant = buildChallenge("antonym", wordLike, allWords, "review", seededRng(seed));
        if (ant.mode === "spelling") continue; // 干扰项不足时降级，跳过
        expect(ant.options).toHaveLength(4);
        for (const opt of ant.options) {
          if (normalizeWord(opt) !== normalizeWord(ant.correct)) {
            expect(antonyms).not.toContain(normalizeWord(opt));
            // #151：反义词题干扰项也不得含本词同义词（全表 19 组碰撞三元组）
            expect(synonyms).not.toContain(normalizeWord(opt));
          }
        }
      }
    }
  });

  // 干扰项不足 3 个时降级为拼写题；无反义词时不拿中文释义当正确答案
  it("#7/#62 干扰项不足时降级为拼写题", () => {
    const tiny = [word, mkWord(2, "ban"), mkWord(3, "allow")];
    const syn = buildChallenge("synonym", word, tiny, "review", () => 0);
    expect(syn.mode).toBe("spelling");
    expect(syn.correct).toBe("prohibit");
    const ant = buildChallenge("antonym", word, tiny, "review", () => 0);
    expect(ant.mode).toBe("spelling");
    expect(ant.correct).toBe("prohibit");
    // alternative 有同义词但无反义词：反义词题降级拼写，而非 correct = 中文释义
    const alt = mkWord(21, "alternative");
    const altAnt = buildChallenge("antonym", alt, richPool, "review", () => 0);
    expect(altAnt.mode).toBe("spelling");
    expect(altAnt.correct).toBe("alternative");
  });
});
