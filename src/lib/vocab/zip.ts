import { deflateRawSync, inflateRawSync } from "node:zlib";

/**
 * 最小 ZIP 读写（Issue #140 Anki .apkg 导入/导出）。
 * 只依赖 node:zlib，不引新包——与项目手写 CSV 解析（src/lib/vocab/parse.ts）的零依赖惯例一致。
 *
 * 读：走中央目录（长度以中央目录为准，兼容写了数据描述符的包）；支持 stored(0) 与
 * deflate(8) 两种压缩方法；拒绝 zip64 / 多分卷 / 加密条目（.apkg 不会用到，遇上就
 * 报明确错误而不是静默错读）。
 * 写：deflate 压缩，UTF-8 文件名。
 */

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

export interface ZipEntryInfo {
  name: string;
  /** 中央目录声明的解压后大小（解压前即可读，zip 炸弹防御就靠它） */
  size: number;
  compressedSize: number;
  method: number;
  flags: number;
  crc: number;
  localHeaderOffset: number;
}

/** 单条目解压后上限（20MB）：.apkg 的 collection.anki2 远小于此 */
export const ZIP_MAX_ENTRY_BYTES = 20 * 1024 * 1024;
/** 整包解压后上限（50MB） */
export const ZIP_MAX_TOTAL_BYTES = 50 * 1024 * 1024;

function entryTooLargeMessage(name: string, maxEntryBytes: number): string {
  return `zip 条目过大：${name}（解压后超过 ${Math.round(maxEntryBytes / 1024 / 1024)}MB）`;
}

const LOCAL_HEADER_SIG = 0x04034b50;
const CENTRAL_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function readU16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function readU32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

/** 只读中央目录，返回条目信息（不解压任何内容，供调用方先做存在性/大小判断）。 */
export function zipListEntries(bytes: Uint8Array): ZipEntryInfo[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEocd(view, bytes.length);
  if (eocd < 0) throw new Error("不是有效的 zip 文件（找不到结束记录）");
  const disk = readU16(view, eocd + 4);
  const cdDisk = readU16(view, eocd + 6);
  const cdCount = readU16(view, eocd + 10);
  const cdSize = readU32(view, eocd + 12);
  const cdOffset = readU32(view, eocd + 16);
  if (disk !== 0 || cdDisk !== 0) throw new Error("不支持多分卷 zip 文件");
  if (cdCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("不支持 zip64 格式");
  }
  if (cdOffset + cdSize > bytes.length) throw new Error("zip 中央目录超出文件范围");
  const out: ZipEntryInfo[] = [];
  let p = cdOffset;
  for (let i = 0; i < cdCount; i++) {
    if (readU32(view, p) !== CENTRAL_HEADER_SIG) throw new Error("zip 中央目录损坏");
    const flags = readU16(view, p + 8);
    const method = readU16(view, p + 10);
    const crc = readU32(view, p + 16);
    const compSize = readU32(view, p + 20);
    const size = readU32(view, p + 24);
    const nameLen = readU16(view, p + 28);
    const extraLen = readU16(view, p + 30);
    const commentLen = readU16(view, p + 32);
    const localOffset = readU32(view, p + 42);
    if (compSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error("不支持 zip64 格式");
    }
    const nameBytes = bytes.subarray(p + 46, p + 46 + nameLen);
    const name = new TextDecoder("utf-8", { fatal: false }).decode(nameBytes);
    if (!name.endsWith("/")) out.push({ name, size, compressedSize: compSize, method, flags, crc, localHeaderOffset: localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function findEocd(view: DataView, length: number): number {
  // EOCD 在文件尾部：注释最长 64KB，从末尾倒着找签名。
  const scanStart = Math.max(0, length - 22 - 65536);
  for (let i = length - 22; i >= scanStart; i--) {
    if (readU32(view, i) === EOCD_SIG) return i;
  }
  return -1;
}

/**
 * 解压一个 zip 包，返回 文件名 → 内容；重名文件以后者为准。
 * opts.only 只解压指定条目（其余跳过不读，.apkg 解析只取 collection 文件，媒体不解压）；
 * opts.entries 可传入已解析好的中央目录（避免同一字节串解析两次）。
 * 解压前先按中央目录声明的大小拒绝超限条目（zip 炸弹防御：先有上限再分配内存）；
 * 但中央目录是攻击者可控的元数据，声明值可能说谎，所以 inflate 时再用
 * maxOutputLength 卡一次输出上限，total 按实际解出的字节累计。
 */
export function unzipSync(
  bytes: Uint8Array,
  opts?: { only?: Set<string>; maxEntryBytes?: number; maxTotalBytes?: number; entries?: ZipEntryInfo[] },
): Map<string, Uint8Array> {
  const maxEntryBytes = opts?.maxEntryBytes ?? ZIP_MAX_ENTRY_BYTES;
  const maxTotalBytes = opts?.maxTotalBytes ?? ZIP_MAX_TOTAL_BYTES;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = opts?.entries ?? zipListEntries(bytes);
  const out = new Map<string, Uint8Array>();
  let total = 0;
  for (const entry of entries) {
    if (opts?.only && !opts.only.has(entry.name)) continue;
    if (entry.flags & 0x1) throw new Error("不支持加密的 zip 文件");
    if (entry.size > maxEntryBytes) throw new Error(entryTooLargeMessage(entry.name, maxEntryBytes));
    // 定位本地文件头，数据区紧跟其后（长度以中央目录为准，数据描述符不影响读取）
    const localOffset = entry.localHeaderOffset;
    if (localOffset + 30 > bytes.length || readU32(view, localOffset) !== LOCAL_HEADER_SIG) {
      throw new Error(`zip 本地文件头损坏：${entry.name}`);
    }
    const localNameLen = readU16(view, localOffset + 26);
    const localExtraLen = readU16(view, localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > bytes.length) throw new Error(`zip 数据超出文件范围：${entry.name}`);
    const raw = bytes.subarray(dataStart, dataEnd);
    let data: Uint8Array;
    if (entry.method === 0) {
      // stored 条目无放大，但中央目录也可能谎报小值：拷贝前按实际长度卡一次，免得报错成“长度不符”
      if (raw.length > maxEntryBytes) throw new Error(entryTooLargeMessage(entry.name, maxEntryBytes));
      data = new Uint8Array(raw);
    } else if (entry.method === 8) {
      try {
        // maxOutputLength 是第二道防线：中央目录声明的大小可能说谎（谎报小值），
        // 没有它，inflate 会先全量分配完才在长度校验处报错
        data = new Uint8Array(inflateRawSync(raw, { maxOutputLength: maxEntryBytes }));
      } catch (e) {
        // 超限识别：code 为主（跨版本稳），文案子串为辅
        const tooLarge =
          e instanceof Error &&
          ((e as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" || e.message.includes("Cannot create a Buffer larger than"));
        if (tooLarge) {
          throw new Error(entryTooLargeMessage(entry.name, maxEntryBytes));
        }
        throw e;
      }
    } else {
      throw new Error(`不支持的 zip 压缩方法 ${entry.method}：${entry.name}`);
    }
    if (data.length !== entry.size) throw new Error(`zip 长度不符：${entry.name}`);
    // total 按实际解出的字节累计（声明值可能说谎）
    total += data.length;
    if (total > maxTotalBytes) throw new Error(`zip 解压后体积过大（超过 ${Math.round(maxTotalBytes / 1024 / 1024)}MB）`);
    if (crc32(data) !== entry.crc) throw new Error(`zip 校验失败：${entry.name}`);
    out.set(entry.name, data);
  }
  return out;
}

/** DOS 时间：zip 规范用本地时间的 2 秒精度；导出文件用当前时间即可。 */
function dosDateTime(d: Date): { time: number; date: number } {
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((Math.floor(d.getSeconds() / 2)) & 0x1f);
  const date = (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0xf) << 5) | (d.getDate() & 0x1f);
  return { time, date };
}

/** 把若干文件打成一个 zip 包（deflate 压缩）。 */
export function zipSync(entries: ZipEntry[]): Uint8Array {
  const encoder = new TextEncoder();
  const now = dosDateTime(new Date());
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const compressed = deflateRawSync(entry.data, { level: 6 });
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_HEADER_SIG, 0);
    local.writeUInt16LE(20, 4); // 解压所需版本
    local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(now.time, 10);
    local.writeUInt16LE(now.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, Buffer.from(nameBytes), compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_HEADER_SIG, 0);
    central.writeUInt16LE(20, 4); // 制作者版本
    central.writeUInt16LE(20, 6); // 解压所需版本
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(now.time, 12);
    central.writeUInt16LE(now.date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // 内部属性
    central.writeUInt32LE(0, 38); // 外部属性
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, Buffer.from(nameBytes));
    offset += local.length + nameBytes.length + compressed.length;
  }
  const cdSize = centralParts.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}
