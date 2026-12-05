import { describe, expect, it } from "vitest";
import { LOAD_CANDIDATES_LIMIT } from "../reading";

/**
 * 候选文章池上限锁定（Issue #104）：
 * #46 实测 100k 篇时 LIMIT 200 为 1.69ms（无 LIMIT 时 464ms）；
 * Perez 2026-12-05 定为 200（#103 用的 500 已废弃）。
 * 只锁常量值，不测查询本身——查询行为由 fresh-db 等端到端测试覆盖。
 */
describe("loadCandidates 上限（Issue #104）", () => {
  it("LOAD_CANDIDATES_LIMIT 为 200", () => {
    expect(LOAD_CANDIDATES_LIMIT).toBe(200);
  });
});
