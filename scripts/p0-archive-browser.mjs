import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import pg from "pg";

const { chromium } = createRequire(join(process.env.PLAYWRIGHT_WORKSPACE, "package.json"))("playwright");
const baseUrl = "http://127.0.0.1:3100";
const screenshotDir = process.env.WORD_ISLAND_VISUAL_DIR;
await mkdir(screenshotDir, { recursive: true });

const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
const browser = await chromium.launch();
try {
  await db.connect();
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await desktop.newPage();
  await page.goto(`${baseUrl}/login`);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await page.getByLabel("用户名").fill("p0_browser_fixture");
  await page.getByLabel("密码", { exact: true }).fill("fixture-password-2026");
  await page.getByLabel("确认密码").fill("fixture-password-2026");
  await page.getByRole("button", { name: "创建账号" }).click();
  await page.waitForURL(`${baseUrl}/`);

  await page.goto(`${baseUrl}/study`);
  await page.getByRole("heading", { name: "开始学习" }).waitFor();
  await page.goto(`${baseUrl}/map`);
  await page.getByText("这一页没有记录。").waitFor();

  const { rows: [{ id }] } = await db.query("select id from users where username = $1", ["p0_browser_fixture"]);
  await db.query(
    "insert into explorations (user_id, region_key, answered, correct, report) values ($1, 'beach', 1, 1, $2)",
    [id, JSON.stringify([{ id: 1, word: "orchard", meaning: "果园", correct: true, mode: "en2zh", nextReviewAt: null, status: "review" }])],
  );
  await db.query(
    "insert into island_raids (user_id, day, waves, waves_total, waves_resolved, coins_earned) values ($1, '2026-12-09', '[]', 6, 2, 15)",
    [id],
  );
  await page.reload();
  const expedition = page.locator("details summary").first();
  await expedition.focus();
  await page.keyboard.press("Enter");
  await page.getByText("orchard", { exact: true }).waitFor();
  await page.screenshot({ path: join(screenshotDir, "242-history-desktop.png") });

  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, storageState: await desktop.storageState() });
  const mobilePage = await mobile.newPage();
  await mobilePage.goto(`${baseUrl}/map`);
  await mobilePage.getByRole("link", { name: "守岛记录", exact: true }).click();
  await mobilePage.getByText("波次 2/6 · 记录金币 15").waitFor();
  assert.equal(await mobilePage.locator("nav[aria-label='记录类型'] a[aria-current='page']").innerText(), "守岛记录");
  assert.equal(await mobilePage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await mobilePage.screenshot({ path: join(screenshotDir, "242-history-mobile.png") });

  await mobilePage.goto(`${baseUrl}/island`);
  await mobilePage.getByRole("heading", { name: "我的岛屿" }).waitFor();
  await mobilePage.getByRole("button", { name: "平面", exact: true }).click();
  await mobilePage.getByRole("img", { name: "我的岛屿" }).waitFor();
  await mobilePage.getByRole("link", { name: "守岛记录" }).waitFor();
  assert.equal(await mobilePage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await mobilePage.screenshot({ path: join(screenshotDir, "242-island-mobile.png") });
  await page.goto(`${baseUrl}/island`);
  await page.getByRole("button", { name: "立体", exact: true }).click();
  await page.locator("canvas").first().waitFor();
  await page.screenshot({ path: join(screenshotDir, "242-island-desktop.png") });
  console.log("Archive desktop and mobile, keyboard details, SVG and Canvas, and direct learning entry passed.");
} finally {
  await db.end();
  await browser.close();
}
