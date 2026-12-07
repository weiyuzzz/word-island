/**
 * 已匹配释义按词性分行（Issue #112；Issue #118 词卡复用同一解析）。
 *
 * 存储格式：translation 原串，多词性段之间用字面 `\n`（反斜杠 + n 两个字符）
 * 连接；个别旧数据里也可能是真换行。解析时两种分隔都认，拼回时一律用
 * 字面 `\n`，与现存储格式一致。
 */

/** 一行释义：词性小框 + 中文意思。无可识别词性标记时 pos 为 null。 */
export interface MeaningSegment {
  /** 词性标记（含点号，如 "n."），无可识别标记时为 null */
  pos: string | null;
  /** 中文意思（不含词性标记） */
  meaning: string;
}

/** 段首可识别的词性标记（字母 + 点号；斜杠 / & 组合如 n./v. 也接受） */
const POS_TAGS = new Set([
  "a",
  "ad",
  "adj",
  "adv",
  "n",
  "v",
  "vt",
  "vi",
  "prep",
  "conj",
  "pron",
  "num",
  "art",
  "comb",
  "interj",
  "int",
  "aux",
  "modal",
  "phr",
  "pl",
  "abbr",
  "inf",
  "pp",
  "pref",
  "pres",
  "past",
  "suf",
  "suff",
]);

const POS_RE = /^((?:[A-Za-z]+\.?)(?:[/&][A-Za-z]+\.?)*\.)\s*/;

/** 从一段释义开头提取词性标记；没有可识别标记时整段作为中文意思保留。 */
function splitSegment(segment: string): MeaningSegment {
  const m = POS_RE.exec(segment);
  if (!m) return { pos: null, meaning: segment };
  const tag = m[1]!;
  const parts = tag
    .slice(0, -1)
    .split(/[/&]/)
    .map((p) => p.replace(/\.$/, "").toLowerCase());
  if (!parts.every((p) => POS_TAGS.has(p))) {
    return { pos: null, meaning: segment };
  }
  // 词性后无内容（如段本身就是 "n."）：仍保留词性，不丢内容
  return { pos: tag, meaning: segment.slice(m[0].length) };
}

/**
 * 按字面 `\n` 与真换行切段，每段拆出段首词性标记。
 * 空段丢弃；整串为空时返回 []（调用方需要可编辑行时自行补一个空段）。
 */
export function parseMeaning(meaning: string): MeaningSegment[] {
  if (!meaning) return [];
  return meaning
    .split(/\\n|\r\n|\r|\n/)
    .map((s) => s.trim())
    .filter((s) => s !== "")
    .map(splitSegment);
}

/** 把各行拼回存储格式：字面 `\n` 连接；单段时原样返回。 */
export function joinMeaning(segments: MeaningSegment[]): string {
  return segments
    .map((s) => {
      // Issue #168 D-9：词性归一化后拼回——用户在复核页把词性改成 `v`（无点号）
      // 就点确认时，存库前补成 `v.`，下次解析才能识别词性，不会把 `v` 丢进正文
      const pos = s.pos ? normalizePosTag(s.pos) : null;
      return pos ? (s.meaning ? `${pos} ${s.meaning}` : pos) : s.meaning;
    })
    .filter((s) => s !== "")
    .join("\\n");
}

/**
 * 词性归一化（Issue #168 D-9）：有字母无点号时自动补 `.`，如 `v` → `v.`、
 * `n/v` → `n/v.`、`n./v` → `n./v.`；已有结尾点号、为空或含其他字符时原样返回。
 * 只认字母、点号与 `/`、`&` 连接符，避免把中文或杂字改写。
 */
export function normalizePosTag(pos: string): string {
  const trimmed = pos.trim();
  if (!trimmed) return trimmed;
  if (trimmed.endsWith(".")) return trimmed;
  if (/^[A-Za-z][A-Za-z./&]*$/.test(trimmed)) return `${trimmed}.`;
  return trimmed;
}

/** 是否含至少一段非空中文意思（复核页“可导入”判断用：只剩词性标记不算）。 */
export function hasMeaning(meaning: string): boolean {
  return parseMeaning(meaning).some((s) => s.meaning.trim() !== "");
}

/** ECDICT pos 列的百分比格式：每段 `词性:占比`，斜杠连接，如 "n:46/v:54" */
const ECDICT_POS_RE = /^([A-Za-z]+:\d+(?:\.\d+)?)(\/[A-Za-z]+:\d+(?:\.\d+)?)*$/;

/**
 * ECDICT pos 百分比格式归一化（Issue #143）。
 *
 * ECDICT 的 pos 列存的是各词性占比（如 "n:46/v:54"），词卡单行兜底会原样
 * 显示。取占比最高的词性，转成与 parseMeaning 一致的展示形式（如 "n."）。
 * 只有整串严格匹配百分比格式、且胜出词性在白名单里时才归一化；其余一律
 * 原样返回，绝不丢内容。并列时取第一个（稳定）。
 */
export function normalizeEcdictPos(pos: string): string {
  if (!pos || !ECDICT_POS_RE.test(pos)) return pos;
  let bestTag = "";
  let bestPct = -1;
  for (const seg of pos.split("/")) {
    const [tag, pctStr] = seg.split(":");
    const pct = Number(pctStr);
    if (pct > bestPct) {
      bestPct = pct;
      bestTag = tag!.toLowerCase();
    }
  }
  if (!POS_TAGS.has(bestTag)) return pos;
  return `${bestTag}.`;
}
