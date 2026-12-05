/**
 * 仅供测试的会话注入（Issue #30）。
 *
 * 本模块只被测试文件（src/server/__tests__/*）导入，生产代码绝不导入它：
 * session.ts 只读 globalThis 上的两个键（键名见 session.ts），不导入本模块，
 * 因此生产构建产物中不含 __setUserForTest 等标识。
 *
 * 注入状态通过 globalThis 在测试进程内共享：vitest 下 NODE_ENV=test，
 * session.ts 的 currentUserId()/currentSessionToken() 会优先读取注入值；
 * 非测试环境一律视作未注入。
 */
import { db } from "@/db";
import { sessions } from "@/db/schema";
import { eq } from "drizzle-orm";

/** 与 src/server/session.ts 中的同名常量保持一致 */
const TEST_USER_ID_KEY = "__wiTestUserId";
const TEST_SESSION_TOKEN_KEY = "__wiTestSessionToken";

type TestSessionGlobals = Record<string, unknown>;

function testGlobals(): TestSessionGlobals {
  return globalThis as unknown as TestSessionGlobals;
}

/** 仅供测试：没有 HTTP 请求上下文时固定当前用户 */
export function __setUserForTest(userId: number | null): void {
  testGlobals()[TEST_USER_ID_KEY] = userId;
}

/** 仅供测试：没有 HTTP 请求上下文时固定当前会话 token（与真实会话行对应） */
export function __setSessionTokenForTest(token: string | null): void {
  testGlobals()[TEST_SESSION_TOKEN_KEY] = token;
}

/** 仅供测试：直接改写某会话的二次验证有效期（用于验证过期逻辑） */
export async function __setAdminVerifiedUntilForTest(token: string, until: Date | null): Promise<void> {
  await db.update(sessions).set({ adminVerifiedUntil: until }).where(eq(sessions.token, token));
}
