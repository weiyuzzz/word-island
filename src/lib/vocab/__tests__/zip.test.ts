import { describe, expect, it } from "vitest";
import { crc32, unzipSync, zipSync } from "../zip";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** 手工拼一个 stored（不压缩）条目的 zip，用于覆盖 method 0 的读取分支。 */
function storedZip(name: string, data: Uint8Array): Uint8Array {
  const nameBytes = enc.encode(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(0, 8);
  local.writeUInt16LE(0, 10);
  local.writeUInt16LE(0x21, 12);
  local.writeUInt32LE(crc32(data), 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(0, 10);
  central.writeUInt16LE(0, 12);
  central.writeUInt16LE(0x21, 14);
  central.writeUInt32LE(crc32(data), 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  central.writeUInt32LE(0, 42);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length + nameBytes.length, 12);
  eocd.writeUInt32LE(local.length + nameBytes.length + data.length, 16);
  return Buffer.concat([local, Buffer.from(nameBytes), Buffer.from(data), central, Buffer.from(nameBytes), eocd]);
}

describe("zip 最小读写（Issue #140）", () => {
  it("打包再解包内容一致（文本 / 二进制 / 空文件 / 中文文件名）", () => {
    const binary = new Uint8Array(256);
    for (let i = 0; i < 256; i++) binary[i] = i;
    const packed = zipSync([
      { name: "hello.txt", data: enc.encode("hello world\n".repeat(100)) },
      { name: "bin/data.bin", data: binary },
      { name: "empty.txt", data: new Uint8Array(0) },
      { name: "中文.txt", data: enc.encode("你好") },
    ]);
    const out = unzipSync(packed);
    expect(out.size).toBe(4);
    expect(dec.decode(out.get("hello.txt"))).toBe("hello world\n".repeat(100));
    expect(out.get("bin/data.bin")).toEqual(binary);
    expect(out.get("empty.txt")?.length).toBe(0);
    expect(dec.decode(out.get("中文.txt"))).toBe("你好");
  });

  it("能读 stored（method 0）条目", () => {
    const out = unzipSync(storedZip("a.txt", enc.encode("stored content")));
    expect(dec.decode(out.get("a.txt"))).toBe("stored content");
  });

  it("空包往返为空", () => {
    expect(unzipSync(zipSync([])).size).toBe(0);
  });

  it("重名文件以后者为准", () => {
    const out = unzipSync(
      zipSync([
        { name: "x.txt", data: enc.encode("first") },
        { name: "x.txt", data: enc.encode("second") },
      ]),
    );
    expect(dec.decode(out.get("x.txt"))).toBe("second");
  });

  it("非 zip / 截断 / 校验失败都抛明确错误", () => {
    expect(() => unzipSync(enc.encode("not a zip at all"))).toThrow("不是有效的 zip");
    const packed = zipSync([{ name: "a.txt", data: enc.encode("abc") }]);
    expect(() => unzipSync(packed.subarray(0, packed.length - 30))).toThrow();
    const tampered = new Uint8Array(packed);
    tampered[35] ^= 0xff; // 改一个数据字节，CRC 对不上
    expect(() => unzipSync(tampered)).toThrow();
  });

  it("zip 炸弹：中央目录声明的解压后大小超限时，解压前就拒绝", () => {
    const real = zipSync([{ name: "collection.anki2", data: enc.encode("x".repeat(100)) }]);
    const buf = new Uint8Array(real);
    const view = new DataView(buf.buffer);
    let eocd = -1;
    for (let i = buf.length - 22; i >= 0; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    expect(eocd).toBeGreaterThan(0);
    const cdOffset = view.getUint32(eocd + 16, true);
    view.setUint32(cdOffset + 24, 100_000_000, true); // 宣称解压后 100MB，实际只有 100 字节
    expect(() => unzipSync(buf)).toThrow(/zip 条目过大/);
  });

  it("only 选项只解压指定条目，其余跳过不读", () => {
    const packed = zipSync([
      { name: "collection.anki2", data: enc.encode("db") },
      { name: "media", data: enc.encode("{}") },
      { name: "0", data: enc.encode("fake-media") },
    ]);
    const out = unzipSync(packed, { only: new Set(["collection.anki2"]) });
    expect(out.size).toBe(1);
    expect(dec.decode(out.get("collection.anki2")!)).toBe("db");
  });

  it("zip 炸弹：中央目录谎报小值时，inflate 输出上限同样挡住", () => {
    // 100KB 全零：压缩后只有约 100 字节，中央目录谎称解压后 100 字节
    const real = zipSync([{ name: "a.txt", data: new Uint8Array(100000) }]);
    const buf = new Uint8Array(real);
    const view = new DataView(buf.buffer);
    let eocd = -1;
    for (let i = buf.length - 22; i >= 0; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    expect(eocd).toBeGreaterThan(0);
    const cdOffset = view.getUint32(eocd + 16, true);
    view.setUint32(cdOffset + 24, 100, true);
    expect(() => unzipSync(buf, { maxEntryBytes: 1000 })).toThrow(/zip 条目过大/);
  });

  it("stored 条目谎报小值时，拷贝前按实际长度挡住", () => {
    const real = storedZip("a.txt", new Uint8Array(2000));
    const buf = new Uint8Array(real);
    const view = new DataView(buf.buffer);
    let eocd = -1;
    for (let i = buf.length - 22; i >= 0; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    expect(eocd).toBeGreaterThan(0);
    const cdOffset = view.getUint32(eocd + 16, true);
    view.setUint32(cdOffset + 24, 100, true); // 中央目录谎称 100 字节，实际 stored 数据 2000 字节
    expect(() => unzipSync(buf, { maxEntryBytes: 1000 })).toThrow(/zip 条目过大/);
  });

  it("总膨胀体积超限时拒绝", () => {
    const packed = zipSync([
      { name: "a.txt", data: enc.encode("123456") },
      { name: "b.txt", data: enc.encode("123456") },
    ]);
    expect(() => unzipSync(packed, { maxTotalBytes: 10 })).toThrow(/解压后体积过大/);
  });

  it("crc32 与已知值一致", () => {
    expect(crc32(enc.encode("123456789"))).toBe(0xcbf43926);
  });
});
