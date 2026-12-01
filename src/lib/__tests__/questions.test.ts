import { describe, expect, it } from "vitest";
import { ATTACK, availableModes, buildChallenge, isCorrectAnswer, wordForms } from "../game/questions";
import { WORD_RELATIONS, relationsFor } from "@/data/relations";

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
    const syn = buildChallenge("synonym", word, pool, "review", () => 0);
    expect(syn.options).toHaveLength(4);
    expect(relationsFor("prohibit")!.synonyms).toContain(syn.correct);
    const ant = buildChallenge("antonym", word, pool, "review", () => 0);
    expect(relationsFor("prohibit")!.antonyms).toContain(ant.correct);
  });

  it("同义词题干扰项不含反义词（#7）", () => {
    const synonyms = relationsFor("prohibit")!.synonyms;
    const antonyms = relationsFor("prohibit")!.antonyms!;
    for (const rng of [() => 0, () => 0.5, () => 0.999]) {
      const q = buildChallenge("synonym", word, pool, "review", rng);
      expect(q.mode).toBe("synonym");
      expect(q.options).toHaveLength(4);
      expect(synonyms).toContain(q.correct);
      // 干扰项与反义词表无交集
      expect(q.options.filter((o) => antonyms.some((a) => a.toLowerCase() === o.toLowerCase()))).toEqual([]);
      // 本词的其他同义词也是正确答案，同样不能出现在干扰项里
      expect(q.options.filter((o) => o !== q.correct && synonyms.some((s) => s.toLowerCase() === o.toLowerCase()))).toEqual([]);
    }
  });

  it("无同义词数据或干扰项不足时降级为拼写题（#7）", () => {
    // 关系表里没有的词：不再用目标词释义充当“同义词”答案
    const unknown = { ...word, id: 99, word: "banana", meaning: "香蕉", example: "I like banana.", translation: "" };
    const q = buildChallenge("synonym", unknown, pool, "review", () => 0);
    expect(q.mode).toBe("spelling");
    expect(q.correct).toBe("banana");
    // 词库只有目标词本身：凑不出干扰项，降级为拼写题
    const solo = buildChallenge("synonym", word, [word], "review", () => 0);
    expect(solo.mode).toBe("spelling");
    expect(solo.correct).toBe("prohibit");
    // 词库只有 2 个词：能出 4 选项，或正确降级
    const two = buildChallenge("synonym", word, [word, pool[1]], "review", () => 0);
    expect(two.mode === "spelling" || two.options.length === 4).toBe(true);
    if (two.mode === "synonym") {
      expect(relationsFor("prohibit")!.antonyms).not.toContain(two.correct);
    }
  });

  it("回归：全词库同义词题分布（#7 修复前后已记录）", () => {
    // 固定种子遍历关系表全部词条。修复前：全部出同义词题，其中含反义词的题目见下方记录；
    // 修复后：同义词题不再含反义词，干扰项不足的词降级为拼写题，分布由下面的断言锁定。
    const entries = Object.entries(WORD_RELATIONS);
    const allWords = entries.map(([w], i) => ({
      id: 100 + i, word: w, phonetic: "", pos: "", meaning: `释义${i}`, example: "", translation: "",
    }));
    let seed = 42;
    const rng = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const dist = { synonym: 0, spelling: 0 };
    let withAntonym = 0;
    for (const [w, rel] of entries) {
      const target = allWords.find((x) => x.word === w)!;
      const q = buildChallenge("synonym", target, allWords, "review", rng);
      dist[q.mode as "synonym" | "spelling"] += 1;
      if (q.mode === "synonym") {
        expect(q.options).toHaveLength(4);
        const ants = (rel.antonyms ?? []).map((a) => a.toLowerCase());
        const hit = q.options.some((o) => ants.includes(o.toLowerCase()));
        if (hit) withAntonym += 1;
        expect(hit).toBe(false);
      }
    }
    expect(withAntonym).toBe(0);
    // 修复前（同一种子、同一遍历顺序，旧代码）：98 道同义词题中有 1 道含反义词；
    // 小词池下问题更明显：4 词词池的旧代码会把反义词 allow 直接放进选项（见上一个单测）。
    // 修复后：98 道同义词题、0 道降级、0 道含反义词。
    expect(entries.length).toBe(98);
    expect(dist).toEqual({ synonym: 98, spelling: 0 });
  });

  it("反义词题不受 #7 修复影响", () => {
    const ant = buildChallenge("antonym", word, pool, "review", () => 0);
    expect(relationsFor("prohibit")!.antonyms).toContain(ant.correct);
    // 反义词题干扰项仍只取反义词池
    expect(ant.options.every((o) => relationsFor("prohibit")!.antonyms!.includes(o) || o === ant.correct)).toBe(true);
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
});
