/**
 * ECDICT ecdict.csv 流式解析器（Issue #96）。
 *
 * ecdict.csv 约两百多万行、UTF-8、CRLF 行尾；definition / translation
 * 字段是双引号括起的多行文本（内含逗号、换行与 "" 转义引号），因此绝不能
 * 按行切分后简单 split(",")，也不能整文件读进内存。
 *
 * 本解析器按块流式消费（AsyncIterable<string | Buffer>），字符状态机处理
 * 引号字段，内存占用只与单个字段有关，与文件总大小无关。
 */

export interface EcdictCsvRow {
  word: string;
  phonetic: string;
  definition: string;
  translation: string;
  pos: string;
  collins: string;
  oxford: string;
  tag: string;
  bnc: string;
  frq: string;
  exchange: string;
}

/** ecdict.csv 的列顺序；detail / audio 两列不入库，直接丢弃。 */
export const ECDICT_COLUMNS = [
  "word",
  "phonetic",
  "definition",
  "translation",
  "pos",
  "collins",
  "oxford",
  "tag",
  "bnc",
  "frq",
  "exchange",
  "detail",
  "audio",
] as const;

const EXPECTED_HEADER = ECDICT_COLUMNS.join(",");

/**
 * 流式解析 ecdict.csv，逐行产出词条（不含表头）。
 * 表头与列数不符时抛错；全空行跳过；文件末尾引号未闭合时抛错。
 */
export async function* parseEcdictCsv(
  input: AsyncIterable<string | Buffer>,
): AsyncGenerator<EcdictCsvRow, void, undefined> {
  const decoder = new TextDecoder("utf-8");
  let buf = "";
  let pos = 0;
  let field = "";
  let fields: string[] = [];
  let inQuotes = false;
  let fieldStart = true;
  let header: string[] | null = null;
  let rowNumber = 0; // 已消费的数据行号（表头不计）

  function finishRow(): EcdictCsvRow | null {
    fields.push(field);
    field = "";
    fieldStart = true;
    const row = fields;
    fields = [];
    if (header === null) {
      if (row.join(",") !== EXPECTED_HEADER) {
        throw new Error(`ECDICT 表头不匹配，期望 ${EXPECTED_HEADER}`);
      }
      header = row;
      return null;
    }
    rowNumber++;
    if (row.length !== ECDICT_COLUMNS.length) {
      throw new Error(`ECDICT 第 ${rowNumber} 行列数错误：期望 ${ECDICT_COLUMNS.length} 列，实际 ${row.length} 列`);
    }
    if (row.every((c) => c === "")) return null; // 空行跳过
    const [word, phonetic, definition, translation, pos, collins, oxford, tag, bnc, frq, exchange] = row;
    return { word, phonetic, definition, translation, pos, collins, oxford, tag, bnc, frq, exchange };
  }

  // 处理 buf 中已有的字符；遇到块边界需要前瞻（"" 转义）时停下，等下一块。
  // 返回产出的词条（可能为空）；final=true 表示流已结束，可消费剩余内容。
  function* processBuffer(final: boolean): Generator<EcdictCsvRow> {
    while (pos < buf.length) {
      const ch = buf[pos]!;
      if (inQuotes) {
        if (ch === '"') {
          if (pos + 1 >= buf.length && !final) return; // 等下一个字符判断是转义还是闭合
          if (buf[pos + 1] === '"') {
            field += '"';
            pos += 2;
          } else {
            inQuotes = false;
            pos += 1;
          }
        } else {
          field += ch;
          pos += 1;
        }
      } else if (fieldStart && ch === '"') {
        inQuotes = true;
        fieldStart = false;
        pos += 1;
      } else if (ch === ",") {
        fields.push(field);
        field = "";
        fieldStart = true;
        pos += 1;
      } else if (ch === "\r") {
        pos += 1; // CRLF 的一半；引号外单独出现也忽略
      } else if (ch === "\n") {
        pos += 1;
        const row = finishRow();
        if (row) yield row;
      } else {
        field += ch;
        fieldStart = false;
        pos += 1;
      }
    }
    // 保留未消费的尾巴（块边界前瞻停下的引号），丢掉已消费的前缀
    if (pos > 0) {
      buf = buf.slice(pos);
      pos = 0;
    }
  }

  for await (const chunk of input) {
    buf += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    for (const row of processBuffer(false)) yield row;
  }
  buf += decoder.decode();
  for (const row of processBuffer(true)) yield row;
  if (inQuotes) throw new Error("ECDICT 文件末尾引号未闭合");
  // 最后一行无换行结尾时，残留的字段也要落盘
  if (field !== "" || fields.length > 0) {
    const row = finishRow();
    if (row) yield row;
  }
  if (header === null) throw new Error("ECDICT 文件为空或缺少表头");
}
