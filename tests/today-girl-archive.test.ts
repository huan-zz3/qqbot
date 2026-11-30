/**
 * today-girl-archive.test.ts —— 今日女友档案（src/today-girl/archive.ts）单元测试。
 *
 * 在 os.tmpdir() 下为每个测试建独立临时目录（t.after 递归清理），不碰仓库 data/。
 * 覆盖：首写/读回、ensureDay 轮转（旧文件删除、内存清空）、启动时非当日 .json 被删、
 * 损坏文件改名归档且不抛、reserveQuota 原子性与 limit<=0、describe 只含本批与截断、
 * record 覆盖同 qq。
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { openArchive, type ArchivedPerson } from "../src/today-girl/archive.js";

/** 建一个独立临时目录，测试结束后递归清理。 */
function makeDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "qqbot-today-girl-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 造一个档案记录；未指定的字段用固定值填充。 */
function person(qq: number, overrides: Partial<ArchivedPerson> = {}): ArchivedPerson {
  return {
    qq,
    name: `群友${qq}`,
    groupId: 2167078726,
    style: "chinese_aesthetic",
    recipe: "photo",
    seed: 42,
    tags: "1girl, solo",
    zh: "一位身材纤细的东方女性。",
    prompt: "final english prompt",
    createdAt: 1_790_000_000_000,
    ...overrides,
  };
}

test("record writes synchronously and a reopened archive reads it back", (t) => {
  const dir = makeDir(t);
  const archive = openArchive(dir, "2026-11-30");
  assert.equal(archive.day(), "2026-11-30");
  assert.equal(archive.count(), 0);

  archive.record(person(12345));
  assert.equal(archive.has(12345), true);
  assert.equal(archive.get(12345)?.name, "群友12345");
  assert.equal(archive.count(), 1);

  const file = join(dir, "2026-11-30.json");
  const onDisk = JSON.parse(readFileSync(file, "utf8")) as { day: string; people: Record<string, ArchivedPerson> };
  assert.equal(onDisk.day, "2026-11-30");
  assert.equal(onDisk.people["12345"]?.seed, 42);

  // 重新打开：内存为权威、文件做恢复
  const reopened = openArchive(dir, "2026-11-30");
  assert.equal(reopened.count(), 1);
  assert.equal(reopened.get(12345)?.prompt, "final english prompt");
});

test("ensureDay rotates: clears memory, writes new file, deletes old ones", (t) => {
  const dir = makeDir(t);
  const archive = openArchive(dir, "2026-11-30");
  archive.record(person(1));
  assert.equal(archive.count(), 1);

  archive.ensureDay("2026-12-01");
  assert.equal(archive.day(), "2026-12-01");
  assert.equal(archive.count(), 0);
  assert.equal(archive.has(1), false);
  assert.equal(existsSync(join(dir, "2026-11-30.json")), false);
  assert.equal(existsSync(join(dir, "2026-12-01.json")), true);

  // 同一个 day 再调：零 IO、状态不变
  archive.record(person(2));
  archive.ensureDay("2026-12-01");
  assert.equal(archive.count(), 1);
});

test("openArchive deletes non-current .json files on startup", (t) => {
  const dir = makeDir(t);
  writeFileSync(join(dir, "2026-11-29.json"), JSON.stringify({ day: "2026-11-29", people: {}, quota: {} }));
  writeFileSync(join(dir, "stray.json"), "{}");
  writeFileSync(join(dir, "keep.txt"), "not json");

  const archive = openArchive(dir, "2026-11-30");
  assert.equal(archive.day(), "2026-11-30");
  const names = readdirSync(dir).sort();
  assert.deepEqual(names, ["2026-11-30.json", "keep.txt"]);
});

test("openArchive renames a corrupt file instead of throwing, and starts empty", (t) => {
  const dir = makeDir(t);
  writeFileSync(join(dir, "2026-11-30.json"), "{not valid json");
  const archive = openArchive(dir, "2026-11-30");
  assert.equal(archive.count(), 0);

  const names = readdirSync(dir);
  assert.ok(names.some((n) => n.startsWith("2026-11-30.json.corrupt-")), `应留下改名归档：${names.join(",")}`);
  assert.ok(names.includes("2026-11-30.json"), "应重建空档案");
});

test("openArchive treats a shape-mismatched file as corrupt", (t) => {
  const dir = makeDir(t);
  writeFileSync(join(dir, "2026-11-30.json"), JSON.stringify({ day: "2026-11-30", people: [1, 2] }));
  const archive = openArchive(dir, "2026-11-30");
  assert.equal(archive.count(), 0);
  assert.ok(readdirSync(dir).some((n) => n.startsWith("2026-11-30.json.corrupt-")));
});

test("ensureDay refuses to rotate backwards", (t) => {
  const dir = makeDir(t);
  const archive = openArchive(dir, "2026-12-01");
  archive.ensureDay("2026-12-02");
  archive.record(person(1));
  assert.equal(archive.day(), "2026-12-02");
  assert.equal(archive.count(), 1);

  // 过期消息算出的旧 dayKey：必须被拒，不能清空/覆盖当日档案。
  archive.ensureDay("2026-12-01");
  assert.equal(archive.day(), "2026-12-02");
  assert.equal(archive.count(), 1);
  assert.equal(archive.has(1), true);
  assert.equal(existsSync(join(dir, "2026-12-01.json")), false);
  assert.equal(existsSync(join(dir, "2026-12-02.json")), true);
});

test("openArchive quarantines an unreadable file instead of overwriting it", (t) => {
  const dir = makeDir(t);
  const file = join(dir, "2026-11-30.json");
  writeFileSync(file, JSON.stringify({ day: "2026-11-30", people: {}, quota: {} }));
  chmodSync(file, 0o000);
  t.after(() => {
    try {
      chmodSync(file, 0o600);
    } catch {
      // 已改名/已删除时忽略
    }
  });

  // root 下 chmod 不阻止读取：此时读取成功、文件不该被归档，跳过该断言。
  let readable = true;
  try {
    readFileSync(file, "utf8");
  } catch {
    readable = false;
  }
  if (readable) return;

  const archive = openArchive(dir, "2026-11-30");
  assert.equal(archive.count(), 0);
  const names = readdirSync(dir);
  assert.ok(
    names.some((n) => n.startsWith("2026-11-30.json.corrupt-")),
    `读取失败应改名归档保留原文件：${names.join(",")}`,
  );
});

test("openArchive cleans up stale .corrupt-* and *.tmp leftovers", (t) => {
  const dir = makeDir(t);
  writeFileSync(join(dir, "2026-11-29.json.corrupt-1700000000000"), "old corrupt");
  writeFileSync(join(dir, "2026-11-30.json.99999.tmp"), "crashed tmp");
  writeFileSync(join(dir, "note.txt"), "unrelated");

  const archive = openArchive(dir, "2026-11-30");
  assert.equal(archive.day(), "2026-11-30");
  const names = readdirSync(dir).sort();
  assert.deepEqual(names, ["2026-11-30.json", "note.txt"]);
});

test("reserveQuota counts up per group and slot and reports exhaustion", (t) => {
  const dir = makeDir(t);
  const archive = openArchive(dir, "2026-11-30");
  assert.equal(archive.reserveQuota(100, "480", 2), true);
  assert.equal(archive.reserveQuota(100, "480", 2), true);
  assert.equal(archive.reserveQuota(100, "480", 2), false); // 用完

  // 不同时段/不同群各自计数
  assert.equal(archive.reserveQuota(100, "720", 2), true);
  assert.equal(archive.reserveQuota(200, "480", 2), true);

  // 落盘持久化：重开后计数仍在
  const reopened = openArchive(dir, "2026-11-30");
  assert.equal(reopened.reserveQuota(100, "480", 2), false);
  const onDisk = JSON.parse(readFileSync(join(dir, "2026-11-30.json"), "utf8")) as {
    quota: Record<string, Record<string, number>>;
  };
  assert.equal(onDisk.quota["100"]?.["480"], 2);
});

test("reserveQuota with limit<=0 always fails and writes nothing", (t) => {
  const dir = makeDir(t);
  const archive = openArchive(dir, "2026-11-30");
  const before = readFileSync(join(dir, "2026-11-30.json"), "utf8");
  assert.equal(archive.reserveQuota(100, "480", 0), false);
  assert.equal(archive.reserveQuota(100, "480", -3), false);
  assert.equal(readFileSync(join(dir, "2026-11-30.json"), "utf8"), before);
});

test("describe only includes the current batch, dedupes, and truncates zh", (t) => {
  const dir = makeDir(t);
  const archive = openArchive(dir, "2026-11-30");
  archive.record(person(1, { style: "ink", zh: "一二三四五六七八九十" }));
  archive.record(person(2)); // 有档案但不在本批

  const records = [
    { userId: 1, name: "甲", fromBot: false },
    { userId: 1, name: "甲重复", fromBot: false },
    { userId: 2, name: "乙", fromBot: false },
    { userId: 3, name: "丙", fromBot: false }, // 无档案
    { userId: 4, name: "机器人", fromBot: true }, // bot 跳过
  ];
  const lines = archive.describe(records, 3);
  assert.equal(lines.length, 2); // 只 1 与 2；1 去重
  assert.equal(lines[0], "- 甲（QQ 1）：风格 ink；画像：一二三…");
  assert.equal(lines[1], "- 乙（QQ 2）：风格 chinese_aesthetic；画像：一位身…");

  // maxChars <= 0 视为不截断
  assert.equal(archive.describe([{ userId: 1, name: "甲", fromBot: false }], 0)[0], "- 甲（QQ 1）：风格 ink；画像：一二三四五六七八九十");

  // 没人命中返回 []
  assert.deepEqual(archive.describe([{ userId: 999, name: "陌生人", fromBot: false }], 300), []);
});

test("record overwrites an existing entry for the same qq", (t) => {
  const dir = makeDir(t);
  const archive = openArchive(dir, "2026-11-30");
  archive.record(person(7, { style: "first", seed: 1 }));
  archive.record(person(7, { style: "second", seed: 2 }));
  assert.equal(archive.count(), 1);
  assert.equal(archive.get(7)?.style, "second");
  assert.equal(archive.get(7)?.seed, 2);

  const reopened = openArchive(dir, "2026-11-30");
  assert.equal(reopened.count(), 1);
  assert.equal(reopened.get(7)?.style, "second");
});
