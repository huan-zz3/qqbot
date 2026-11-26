/**
 * gen-styles.test.ts —— 风格库（src/gen/styles.ts）单元测试。
 *
 * 在 os.tmpdir() 下为每个测试建独立临时目录（t.after 递归清理），覆盖：正常扫描与读取
 * （简介/正文切分、list 按名排序）、非法文件名、同名冲突、空目录/目录缺失/路径非目录/超限文件、
 * 懒重扫（mtime 变化触发、目录被删抛错）、非 .md/.txt 文件忽略与扩展名大小写不敏感；
 * 以及坏格式（缺 `---`、简介空、正文空）、CRLF 切分、运行期改内容不触发重扫也立即生效。
 * styles 经 logger 间接引到 config；node --test 下 NODE_TEST_CONTEXT 置位、不读本地 .env，静态 import 安全。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { test, type TestContext } from "node:test";

import { loadStyles, StyleError } from "../src/gen/styles.js";

/** 建一个独立临时目录，测试结束后递归清理。 */
function makeDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "qqbot-styles-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 按新格式拼一个风格文件内容：简介 + `---` + 正文。 */
function styleFile(intro: string, body: string): string {
  return `${intro}\n---\n${body}`;
}

/** 断言 fn 抛 StyleError，且错误信息包含给定的每个子串。 */
function assertStyleError(fn: () => unknown, ...parts: string[]): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof StyleError, `应抛 StyleError，实际是：${error}`);
    for (const part of parts) {
      assert.ok(error.message.includes(part), `错误信息缺「${part}」：${error.message}`);
    }
    return true;
  });
}

// 正常扫描：.md/.txt 都认；names() 字母排序；list() 按名给简介；read() 只返回正文（trim 后）；
// 相对路径规范化成绝对路径。
test("loadStyles scans styles, sorts names, lists intros, reads bodies, resolves dir", (t) => {
  const dir = makeDir(t);
  writeFileSync(join(dir, "ink.txt"), styleFile("  钢笔风  ", "  收尾要冷。  "));
  writeFileSync(join(dir, "cinematic.md"), styleFile("电影感写法。", "镜头语言。"));
  // 故意传相对路径（相对进程启动目录），验证 resolve() 规范化。
  const book = loadStyles(relative(process.cwd(), dir));
  assert.equal(book.dir, dir);
  assert.equal(isAbsolute(book.dir), true);
  assert.deepEqual(book.names(), ["cinematic", "ink"]);
  assert.deepEqual(book.list(), [
    { name: "cinematic", intro: "电影感写法。" },
    { name: "ink", intro: "钢笔风" },
  ]);
  assert.equal(book.read("ink"), "收尾要冷。");
  assert.equal(book.read("cinematic"), "镜头语言。");
});

// 非法文件名：中文、空格、大写都算非法，抛 StyleError 且错误信息点名文件。
test("loadStyles rejects illegal style names, naming the file", (t) => {
  for (const bad of ["中文.md", "Bad Name.md", "UPPER.md"]) {
    const dir = makeDir(t);
    writeFileSync(join(dir, bad), styleFile("简介", "正文"));
    assertStyleError(() => loadStyles(dir), bad);
  }
});

// 同名不同扩展（a.md 与 a.txt）冲突，错误信息点名两个文件。
test("loadStyles rejects duplicate style names across extensions", (t) => {
  const dir = makeDir(t);
  writeFileSync(join(dir, "a.md"), styleFile("甲", "甲正文"));
  writeFileSync(join(dir, "a.txt"), styleFile("乙", "乙正文"));
  assertStyleError(() => loadStyles(dir), "a.md", "a.txt");
});

// 空目录、目录不存在、路径是普通文件、单文件超 64KB，全都抛 StyleError。
test("loadStyles rejects empty dir, missing dir, file path, and oversized style", (t) => {
  const empty = makeDir(t);
  assertStyleError(() => loadStyles(empty), "没有任何 .md/.txt");

  assertStyleError(() => loadStyles(join(empty, "missing")), "风格目录不存在或不是目录");

  const filePath = join(empty, "not-a-dir.md");
  writeFileSync(filePath, "x");
  assertStyleError(() => loadStyles(filePath), "风格目录不存在或不是目录");

  const big = makeDir(t);
  writeFileSync(join(big, "huge.md"), "x".repeat(65537));
  assertStyleError(() => loadStyles(big), "huge.md", "65537");
});

// 坏格式：缺 `---` 分隔行、简介为空、正文为空，启动扫描即抛 StyleError 并点名文件。
test("loadStyles rejects a style without separator or with an empty intro/body", (t) => {
  const broken = [
    ["nosep.md", "只有简介\n没有分隔行"],
    ["nointro.md", "\n---\n只有正文"],
    ["nobody.md", "只有简介\n---\n\n  \n"],
  ] as const;
  for (const [file, content] of broken) {
    const dir = makeDir(t);
    writeFileSync(join(dir, file), content);
    assertStyleError(() => loadStyles(dir), file);
  }
});

// CRLF 换行同样能切分：分隔行前的 \r 被 trim 掉。
test("parse splits CRLF style files", (t) => {
  const dir = makeDir(t);
  writeFileSync(join(dir, "win.md"), "简介第一行\r\n简介第二行\r\n---\r\n正文第一行\r\n正文第二行\r\n");
  const book = loadStyles(dir);
  assert.deepEqual(book.list(), [{ name: "win", intro: "简介第一行\n简介第二行" }]);
  assert.equal(book.read("win"), "正文第一行\n正文第二行");
});

// 懒重扫：目录 mtime 变化后 names()/read() 看到新文件；目录被删后调用抛 StyleError。
test("names and read lazily rescan on dir mtime change and throw after dir removal", (t) => {
  const dir = makeDir(t);
  writeFileSync(join(dir, "a.md"), styleFile("风格甲", "甲正文"));
  const book = loadStyles(dir);
  assert.deepEqual(book.names(), ["a"]);

  // 新增第二个风格；显式把目录 mtime 设成未来时间，确保与上次扫描记录的值必然不同
  //（不依赖文件系统 mtime 精度；同秒窗口规格本身允许，但测试要稳定）。
  writeFileSync(join(dir, "b.md"), styleFile("风格乙", "乙正文"));
  const later = new Date(Date.now() + 1000);
  utimesSync(dir, later, later);
  assert.deepEqual(book.names(), ["a", "b"]);
  assert.equal(book.read("b"), "乙正文");

  // 删除目录：下次调用抛 StyleError（运行期由工具层转成失败文本，不 crash）。
  rmSync(dir, { recursive: true, force: true });
  assertStyleError(() => book.names(), "风格目录不存在或不是目录");
  assertStyleError(() => book.read("a"), "风格目录不存在或不是目录");
});

// 运行期只改内容（不碰目录 mtime、不触发重扫）：list()/read() 每次现读现解析，立即反映新内容；
// 改成坏格式后下一次调用抛 StyleError。
test("content changes are picked up without a rescan, and broken content throws on call", (t) => {
  const dir = makeDir(t);
  const file = join(dir, "a.md");
  writeFileSync(file, styleFile("旧简介", "旧正文"));
  const book = loadStyles(dir);
  const dirMtime = statSync(dir).mtimeMs;

  writeFileSync(file, styleFile("新简介", "新正文"));
  // 只改内容不改目录本身：目录 mtime 不变，走的是「不重扫、现读」路径。
  assert.equal(statSync(dir).mtimeMs, dirMtime);
  assert.deepEqual(book.list(), [{ name: "a", intro: "新简介" }]);
  assert.equal(book.read("a"), "新正文");

  // 改成缺分隔行的坏内容：调用时抛 StyleError，且点名文件。
  writeFileSync(file, "只有简介没有分隔行");
  assertStyleError(() => book.list(), "a.md");
  assertStyleError(() => book.read("a"), "a.md");
});

// 非 .md/.txt 文件忽略；扩展名大小写不敏感（.MD 也认）；带 .md 的子目录不是文件，忽略。
test("loadStyles ignores non-style files and accepts case-insensitive extensions", (t) => {
  const dir = makeDir(t);
  writeFileSync(join(dir, "cinematic.md"), styleFile("电影", "电影正文"));
  writeFileSync(join(dir, "ink.MD"), styleFile("墨水", "墨水正文"));
  writeFileSync(join(dir, "style.css"), "body{}");
  writeFileSync(join(dir, "data.bin"), "bin");
  writeFileSync(join(dir, "noext"), "plain");
  mkdirSync(join(dir, "sub.md"));
  const book = loadStyles(dir);
  assert.deepEqual(book.names(), ["cinematic", "ink"]);
  assert.equal(book.read("ink"), "墨水正文");
});
