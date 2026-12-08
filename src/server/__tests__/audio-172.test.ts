import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db, pool } from "@/db";
import { wordAudio } from "@/db/schema";
import { fetchAndStoreAudio } from "../audio";

/**
 * Issue #172：TTS 缓存入库前必须校验上游 Content-Type 与音频魔数。
 * 上游返回非音频体（HTML 错误页等）时不得入库，fetchAndStoreAudio 返回 false
 * （route 已有 502 路径，无需改 route）。
 */

function mp3Id3Body(): Buffer {
  const body = Buffer.alloc(600, 0);
  body.write("ID3", 0, "ascii");
  return body;
}

function mp3FrameBody(): Buffer {
  const body = Buffer.alloc(600, 0);
  body[0] = 0xff;
  body[1] = 0xfb; // MPEG 帧同步：0xFF + 第二字节高 3 位为 1
  return body;
}

function mp4Body(): Buffer {
  const body = Buffer.alloc(600, 0);
  body.writeUInt32BE(600, 0);
  body.write("ftyp", 4, "ascii");
  body.write("isom", 8, "ascii");
  return body;
}

function htmlBody(): Buffer {
  return Buffer.from(
    `<html><head><title>error</title></head><body>${"x".repeat(600)}</body></html>`,
    "utf8",
  );
}

function mockFetch(contentType: string | null, body: Buffer): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      const headers = new Headers();
      if (contentType !== null) headers.set("content-type", contentType);
      return new Response(new Uint8Array(body), { status: 200, headers });
    }),
  );
}

async function storedRow(wordKey: string) {
  const [row] = await db.select().from(wordAudio).where(eq(wordAudio.wordKey, wordKey)).limit(1);
  return row;
}

describe("fetchAndStoreAudio 上游校验（Issue #172）", () => {
  beforeAll(async () => {
    await db.delete(wordAudio);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await db.delete(wordAudio);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("text/html + HTML 体（>512B）：拒绝入库，返回 false", async () => {
    mockFetch("text/html; charset=utf-8", htmlBody());
    expect(await fetchAndStoreAudio("172html", "us")).toBe(false);
    expect(await storedRow("172html")).toBeUndefined();
  });

  it("audio/mpeg + HTML 体：魔数不符，拒绝入库", async () => {
    mockFetch("audio/mpeg", htmlBody());
    expect(await fetchAndStoreAudio("172mpeghtml", "us")).toBe(false);
    expect(await storedRow("172mpeghtml")).toBeUndefined();
  });

  it("text/html + 有效 MP3 体：Content-Type 不符，拒绝入库", async () => {
    mockFetch("text/html", mp3Id3Body());
    expect(await fetchAndStoreAudio("172htmlmp3", "us")).toBe(false);
    expect(await storedRow("172htmlmp3")).toBeUndefined();
  });

  it("audio/mpeg + ID3 体：入库成功", async () => {
    mockFetch("audio/mpeg", mp3Id3Body());
    expect(await fetchAndStoreAudio("172id3", "us")).toBe(true);
    const row = await storedRow("172id3");
    expect(row).toBeDefined();
    expect(row?.contentType).toBe("audio/mpeg");
  });

  it("audio/mpeg + FF FB 帧同步体：入库成功", async () => {
    mockFetch("audio/mpeg", mp3FrameBody());
    expect(await fetchAndStoreAudio("172frame", "us")).toBe(true);
    expect(await storedRow("172frame")).toBeDefined();
  });

  it("audio/mp4 + ftyp 体：入库成功", async () => {
    mockFetch("audio/mp4", mp4Body());
    expect(await fetchAndStoreAudio("172mp4", "us")).toBe(true);
    expect(await storedRow("172mp4")).toBeDefined();
  });

  it("无 Content-Type 头 + 有效 MP3 体：以魔数为准，入库成功", async () => {
    mockFetch(null, mp3Id3Body());
    expect(await fetchAndStoreAudio("172noct", "us")).toBe(true);
    const row = await storedRow("172noct");
    expect(row).toBeDefined();
    expect(row?.contentType).toBe("audio/mpeg");
  });

  it("audio/mpeg 带参数 + ID3 体：去参数后校验通过，入库成功", async () => {
    mockFetch("Audio/MPEG; charset=binary", mp3Id3Body());
    expect(await fetchAndStoreAudio("172params", "us")).toBe(true);
    expect(await storedRow("172params")).toBeDefined();
  });

  it("短体（<512B）原有行为不变：仍拒绝", async () => {
    mockFetch("audio/mpeg", Buffer.from("ID3", "ascii"));
    expect(await fetchAndStoreAudio("172short", "us")).toBe(false);
    expect(await storedRow("172short")).toBeUndefined();
  });
});
