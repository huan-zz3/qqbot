/**
 * env-file.test.ts —— `.env` 读取 / 注入 / 原子改写（src/env-file.ts）单元测试。
 *
 * 覆盖：dotenv 格式解析（注释、export 前缀、引号）；writeEnvKey 的新建/更新全部同名行/
 * 清空成空值/CRLF 保留/原文件 mode 保留/文件不存在抛错/特殊字符加引号；
 * applyToProcessEnv 不覆盖 baseline、删除消失的注入键；restoreProcessEnv 用 delete 回滚。
 *
 * 注意：本文件不 import config.ts，所以 env-file 的模块状态只由这里的调用改变；
 * 进程里 NODE_TEST_CONTEXT 已置位（tsx --test），initEnvFile 不会读仓库 .env。
 */
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import {
  applyToProcessEnv,
  commitInjected,
  initEnvFile,
  parseEnvFile,
  restoreProcessEnv,
  snapshotKeys,
  writeEnvKey,
} from "../src/env-file.js";

const dirs: string[] = [];

/** 建一个临时目录并登记清理。 */
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "env-file-"));
  dirs.push(dir);
  return dir;
}

/** 在临时目录里写一个 .env 并返回路径。 */
function envFile(content: string): string {
  const path = join(tempDir(), ".env");
  writeFileSync(path, content);
  return path;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

test("parseEnvFile handles comments, export prefixes and quotes", () => {
  const path = envFile(
    ["# 一行注释", "PLAIN=value", "export EXPORTED=1", 'QUOTED="a b#c"', "SINGLE='x y'", ""].join("\n"),
  );
  const parsed = parseEnvFile(path);
  assert.equal(parsed.exists, true);
  assert.deepEqual(parsed.values, {
    PLAIN: "value",
    EXPORTED: "1",
    QUOTED: "a b#c",
    SINGLE: "x y",
  });
  assert.deepEqual(parsed.warnings, []);
});

test("parseEnvFile reports a missing file without throwing", () => {
  const parsed = parseEnvFile(join(tempDir(), ".env"));
  assert.deepEqual(parsed, { values: {}, exists: false, warnings: [] });
});

test("writeEnvKey appends a missing key with a trailing newline", () => {
  const path = envFile("A=1"); // 原文末尾没有换行
  writeEnvKey(path, "B", "2");
  assert.equal(readFileSync(path, "utf8"), "A=1\nB=2\n");
});

test("writeEnvKey updates every duplicate line but leaves comments alone", () => {
  const path = envFile("K=1\n# K=9 注释\nK=2\nexport K=3\n");
  writeEnvKey(path, "K", "4");
  assert.equal(readFileSync(path, "utf8"), "K=4\n# K=9 注释\nK=4\nexport K=4\n");
});

test("writeEnvKey writes an empty value as KEY=", () => {
  const path = envFile("K=1\n");
  writeEnvKey(path, "K", "");
  assert.equal(readFileSync(path, "utf8"), "K=\n");
});

test("writeEnvKey keeps CRLF line endings", () => {
  const path = envFile("A=1\r\nK=1\r\n");
  writeEnvKey(path, "K", "2");
  assert.equal(readFileSync(path, "utf8"), "A=1\r\nK=2\r\n");
});

test("writeEnvKey preserves the file mode", () => {
  const path = envFile("K=1\n");
  chmodSync(path, 0o600);
  writeEnvKey(path, "K", "2");
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("writeEnvKey quotes values containing whitespace or #", () => {
  const path = envFile("A=1\n");
  writeEnvKey(path, "T", "a#b c");
  assert.equal(readFileSync(path, "utf8"), 'A=1\nT="a#b c"\n');
  // 带空格的普通值能原样读回（不加转义也无需还原）。
  writeEnvKey(path, "T", "hello world");
  assert.equal(parseEnvFile(path).values.T, "hello world");
});

test("writeEnvKey rejects values it cannot write back losslessly", () => {
  const path = envFile("K=1\n");
  const before = readFileSync(path);
  for (const value of ['a"b', "a\\b", "a\nb", "a\rb"]) {
    assert.throws(() => writeEnvKey(path, "K", value), /无法无损/);
  }
  assert.deepEqual(readFileSync(path), before);
});

test("writeEnvKey rewrites KEY: value to KEY=value without adding a duplicate", () => {
  const path = envFile("A: 1\nK: 2\n");
  writeEnvKey(path, "K", "3");
  assert.equal(readFileSync(path, "utf8"), "A: 1\nK=3\n");
});

test("writeEnvKey refuses a non-UTF-8 file and leaves the bytes untouched", () => {
  const path = join(tempDir(), ".env");
  const bytes = Buffer.from([0xff, 0xfe, 0x41, 0x3d, 0x31]);
  writeFileSync(path, bytes);
  assert.throws(() => writeEnvKey(path, "K", "1"), /UTF-8/);
  assert.deepEqual(readFileSync(path), bytes);
});

test("writeEnvKey keeps a group-writable mode regardless of umask", () => {
  const path = envFile("K=1\n");
  chmodSync(path, 0o664);
  writeEnvKey(path, "K", "2");
  assert.equal(statSync(path).mode & 0o777, 0o664);
});

test("writeEnvKey throws for a missing file instead of creating it", () => {
  const path = join(tempDir(), ".env");
  assert.throws(() => writeEnvKey(path, "K", "1"), /找不到/);
});

test("applyToProcessEnv keeps baseline keys, injects new ones and deletes vanished ones", () => {
  process.env.EF_BASELINE = "systemd";
  initEnvFile(); // baseline = 当前 process.env，不读仓库 .env（NODE_TEST_CONTEXT）
  applyToProcessEnv({ EF_BASELINE: "from-file", EF_NEW: "x" });
  assert.equal(process.env.EF_BASELINE, "systemd");
  assert.equal(process.env.EF_NEW, "x");
  // 提交后，下一次 values 里没有 EF_NEW 就该被删掉。
  commitInjected({ EF_BASELINE: "from-file", EF_NEW: "x" });
  applyToProcessEnv({});
  assert.equal(process.env.EF_NEW, undefined);
  assert.equal(process.env.EF_BASELINE, "systemd");
  delete process.env.EF_BASELINE;
});

test("restoreProcessEnv deletes keys that did not exist (never writes 'undefined')", () => {
  process.env.RESTORE_A = "before";
  delete process.env.RESTORE_B;
  const prev = snapshotKeys(["RESTORE_A", "RESTORE_B"]);
  process.env.RESTORE_A = "after";
  process.env.RESTORE_B = "now";
  restoreProcessEnv(prev);
  assert.equal(process.env.RESTORE_A, "before");
  assert.equal("RESTORE_B" in process.env, false);
  assert.notEqual(process.env.RESTORE_B, "undefined");
  delete process.env.RESTORE_A;
});
