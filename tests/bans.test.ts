/**
 * bans.test.ts —— 封禁名单（src/chat/bans.ts）测试。
 *
 * 覆盖：指令解析（含全角空格）、管理员/机器人自身/环境变量遮蔽的拒绝、已在名单不写盘、
 * 成功写盘后内存与 .env 一致、写盘失败不动内存、解封后行清空且保留其余行与注释。
 *
 * 注意：config.ts 在 import 时按 process.cwd() 解析 ENV_PATH，所以先 chdir 到临时目录再动态 import，
 * 这样 banUser() 内部的 reloadConfig() 读写的也是临时 .env，绝不碰仓库 .env。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

process.env.NODE_TEST_CONTEXT = "1";
process.env.LOG_LEVEL = "silent";
process.env.DEEPSEEK_API_KEY = "test-key";
process.env.IMAGES_ENABLED = "false";
process.env.STICKERS_ENABLED = "false";

const workDir = mkdtempSync(join(tmpdir(), "bans-"));
// ENV_PATH 在 env-file.ts 模块加载时按 cwd 解析，必须在 import 前切换。
process.chdir(workDir);
const envPath = join(workDir, ".env");
const repoRoot = fileURLToPath(new URL("../", import.meta.url));

const { config } = await import("../src/config.js");
const { banUser, bannedIds, formatBanList, parseBanCommand, unbanUser } = await import("../src/chat/bans.js");

after(() => {
  rmSync(workDir, { recursive: true, force: true });
});

/** 重置 .env 与内存名单（两者保持一致，模拟一次成功加载后的状态）。 */
function seed(ids: number[], content: string): void {
  writeFileSync(envPath, content);
  config.bot.bannedUsers.clear();
  for (const id of ids) config.bot.bannedUsers.add(id);
}

const ctx = { admins: new Set<number>([42]) };

test("parseBanCommand recognizes list/ban/unban and full-width spaces", () => {
  assert.deepEqual(parseBanCommand("/封禁"), { kind: "list" });
  assert.deepEqual(parseBanCommand("/封禁 123"), { kind: "ban", target: 123 });
  assert.deepEqual(parseBanCommand("/封禁\u3000123"), { kind: "ban", target: 123 });
  assert.deepEqual(parseBanCommand("/解封 123"), { kind: "unban", target: 123 });
  assert.deepEqual(parseBanCommand("/解封"), { kind: "invalid", reason: "用法：/解封 <QQ号>" });
  assert.deepEqual(parseBanCommand("/封禁 abc"), { kind: "invalid", reason: "QQ 号不合法：abc" });
  assert.deepEqual(parseBanCommand("/解封 0"), { kind: "invalid", reason: "QQ 号不合法：0" });
  assert.equal(parseBanCommand("你好"), undefined);
  assert.equal(parseBanCommand("/启动"), undefined);
});

test("formatBanList handles empty and non-empty lists", () => {
  assert.equal(formatBanList([]), "封禁名单为空");
  assert.equal(formatBanList([111, 222]), "封禁名单（2）：111, 222");
});

test("banUser refuses administrators", () => {
  seed([], "");
  const outcome = banUser(42, ctx);
  assert.equal(outcome.ok, false);
  assert.match(outcome.ok === false ? outcome.reason : "", /不能封禁管理员/);
  assert.equal(readFileSync(envPath, "utf8"), "");
});

test("banUser refuses the bot itself", () => {
  seed([], "");
  const outcome = banUser(999, { admins: new Set(), selfId: 999 });
  assert.equal(outcome.ok, false);
  assert.match(outcome.ok === false ? outcome.reason : "", /不能封禁机器人自己/);
});

test("banUser refuses invalid QQ numbers", () => {
  seed([], "");
  const outcome = banUser(0, ctx);
  assert.equal(outcome.ok, false);
  assert.match(outcome.ok === false ? outcome.reason : "", /QQ 号不合法/);
});

test("an already banned QQ is reported unchanged without rewriting .env", () => {
  const content = "BOT_BANNED_USERS=111\n# 保留注释\nOTHER=1\n";
  seed([111], content);
  const outcome = banUser(111, ctx);
  assert.deepEqual(outcome, { ok: true, action: "unchanged", ids: [111] });
  assert.equal(readFileSync(envPath, "utf8"), content);
});

test("a successful ban writes .env and updates the in-memory list", () => {
  seed([111], "BOT_BANNED_USERS=111\nOTHER=keep\n");
  const outcome = banUser(555, ctx);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.ok === true ? outcome.action : "", "banned");
  assert.deepEqual(bannedIds(), [111, 555]);
  assert.equal(readFileSync(envPath, "utf8"), "BOT_BANNED_USERS=111,555\nOTHER=keep\n");
  assert.equal(config.bot.bannedUsers.has(555), true);
});

test("a missing .env is rejected before writing and leaves memory untouched", () => {
  seed([111], "BOT_BANNED_USERS=111\n");
  const before = readFileSync(envPath, "utf8");
  const missing = join(workDir, "does-not-exist.env");
  const outcome = banUser(777, ctx, missing);
  assert.equal(outcome.ok, false);
  assert.match(outcome.ok === false ? outcome.reason : "", /读取 .*does-not-exist\.env 失败/);
  assert.deepEqual(bannedIds(), [111]);
  assert.equal(readFileSync(envPath, "utf8"), before);
});

test("unban removes the QQ and preserves the rest of the file", () => {
  seed([333, 555], "BOT_BANNED_USERS=333,555\n# 保留注释\nOTHER=keep\n");
  const outcome = unbanUser(555, ctx);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.ok === true ? outcome.action : "", "unbanned");
  assert.deepEqual(bannedIds(), [333]);
  assert.equal(readFileSync(envPath, "utf8"), "BOT_BANNED_USERS=333\n# 保留注释\nOTHER=keep\n");

  // 最后一个也解封后，该行变成空值而不是被删除。
  const last = unbanUser(333, ctx);
  assert.equal(last.ok, true);
  assert.deepEqual(bannedIds(), []);
  assert.match(readFileSync(envPath, "utf8"), /^BOT_BANNED_USERS=$/m);
});

test("unban of a QQ that is not banned is reported unchanged", () => {
  seed([], "BOT_BANNED_USERS=\n");
  assert.deepEqual(unbanUser(888, ctx), { ok: true, action: "unchanged", ids: [] });
});

test("a ban uses the .env list as baseline, so manually added ids survive", () => {
  seed([], "BOT_BANNED_USERS=111\n");
  const outcome = banUser(555, ctx);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.ok === true ? outcome.action : "", "banned");
  assert.equal(readFileSync(envPath, "utf8"), "BOT_BANNED_USERS=111,555\n");
  assert.deepEqual(bannedIds(), [111, 555]);
});

test("unchanged is judged from the .env list, not the in-memory snapshot", () => {
  const content = "BOT_BANNED_USERS=111\n";
  seed([], content);
  assert.deepEqual(banUser(111, ctx), { ok: true, action: "unchanged", ids: [111] });
  assert.equal(readFileSync(envPath, "utf8"), content);
});

test("an invalid id in .env is rejected by name and nothing is written", () => {
  const content = "BOT_BANNED_USERS=111,abc\n";
  seed([111], content);
  const outcome = banUser(555, ctx);
  assert.equal(outcome.ok, false);
  assert.match(outcome.ok === false ? outcome.reason : "", /非法项：abc/);
  assert.equal(readFileSync(envPath, "utf8"), content);
  assert.deepEqual(bannedIds(), [111]);
});

test("unban builds from the .env list so other manually edited ids survive", () => {
  seed([], "BOT_BANNED_USERS=111,222\n");
  const outcome = unbanUser(111, ctx);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.ok === true ? outcome.action : "", "unbanned");
  assert.equal(readFileSync(envPath, "utf8"), "BOT_BANNED_USERS=222\n");
  assert.deepEqual(bannedIds(), [222]);
});

test("banUser refuses when BOT_BANNED_USERS is provided by the real process env", () => {
  // baseline 在模块 import 时快照，必须另起进程（先设 env 再 import）。
  const bansUrl = new URL("../src/chat/bans.ts", import.meta.url).href;
  const script = [
    'process.env.NODE_TEST_CONTEXT = "1";',
    'process.env.LOG_LEVEL = "silent";',
    `process.env.DEEPSEEK_API_KEY = "test-key";`,
    'process.env.IMAGES_ENABLED = "false";',
    'process.env.STICKERS_ENABLED = "false";',
    'process.env.BOT_BANNED_USERS = "1";',
    `const { banUser } = await import(${JSON.stringify(bansUrl)});`,
    'console.log(JSON.stringify(banUser(2, { admins: new Set() })));',
  ].join("\n");
  const scriptPath = join(workDir, "shadow.mts");
  writeFileSync(scriptPath, `${script}\n`);

  const child = spawnSync(process.execPath, ["--import", "tsx", scriptPath], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, BOT_BANNED_USERS: "1" },
  });
  assert.equal(child.status, 0, child.stderr);
  const outcome = JSON.parse(child.stdout.trim().split("\n").pop()!) as { ok: boolean; reason?: string };
  assert.equal(outcome.ok, false);
  assert.match(outcome.reason ?? "", /BOT_BANNED_USERS 由进程环境变量提供/);
});
