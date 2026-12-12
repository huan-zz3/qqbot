/**
 * news-state.test.ts —— src/news/state.js 的读写、首次运行与损坏归档。
 *
 * 全部用 mkdtemp 临时目录，不碰 data/，不联网。
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.NODE_TEST_CONTEXT = "1";
process.env.LOG_LEVEL = "silent";

const { readState, writeState, isReportState, isTrackState } = await import("../src/news/state.js");
import type { ReportState } from "../src/news/types.js";

async function tempFile(): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), "qqbot-news-state-"));
  return { dir, file: join(dir, "report.json") };
}

test("首次运行：ENOENT 返回 undefined", async () => {
  const { dir, file } = await tempFile();
  try {
    assert.equal(await readState(file, isReportState), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("原子写后能读回，文件权限 0o600", async () => {
  const { dir, file } = await tempFile();
  const state: ReportState = {
    version: 1,
    trending: [{ url: "https://example.com/1", rank: 1, title: "Grind Tweaks" }],
    seenUpdateKeys: ["nexus-355@100"],
  };
  try {
    await writeState(file, state);
    assert.deepEqual(await readState(file, isReportState), state);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    // 没有残留 tmp 文件。
    assert.deepEqual((await readdir(dir)).sort(), ["report.json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("JSON 损坏：归档为 .corrupt-<ts> 并返回 undefined", async () => {
  const { dir, file } = await tempFile();
  try {
    await writeFile(file, "{not json", "utf8");
    assert.equal(await readState(file, isReportState), undefined);
    const names = await readdir(dir);
    const archived = names.filter((name) => /^report\.json\.corrupt-\d+$/.test(name));
    assert.equal(archived.length, 1);
    assert.equal(await readFile(join(dir, archived[0]!), "utf8"), "{not json");
    // 原文件已挪走，后续写入可按首次运行重建。
    await writeState(file, { version: 1, trending: [], seenUpdateKeys: [] });
    assert.deepEqual(await readState(file, isReportState), { version: 1, trending: [], seenUpdateKeys: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("结构不合法：同样归档并按首次运行处理", async () => {
  const { dir, file } = await tempFile();
  try {
    await writeFile(file, JSON.stringify({ version: 1, trending: [], seenUpdateKeys: [1] }), "utf8");
    assert.equal(await readState(file, isReportState), undefined);
    const names = await readdir(dir);
    assert.equal(names.filter((name) => name.includes(".corrupt-")).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("isReportState：seenCnUpdateKeys 可选，旧文件缺字段合法", () => {
  assert.equal(isReportState({ version: 1, trending: [], seenUpdateKeys: [] }), true);
  assert.equal(
    isReportState({ version: 1, trending: [], seenUpdateKeys: [], seenCnUpdateKeys: ["cn-1@100"] }),
    true,
  );
  assert.equal(
    isReportState({ version: 1, trending: [], seenUpdateKeys: [], seenCnUpdateKeys: [] }),
    true,
  );
  assert.equal(
    isReportState({ version: 1, trending: [], seenUpdateKeys: [], seenCnUpdateKeys: "cn-1@100" }),
    false,
  );
  assert.equal(
    isReportState({ version: 1, trending: [], seenUpdateKeys: [], seenCnUpdateKeys: [1] }),
    false,
  );
});

test("isTrackState：结构校验", () => {
  assert.equal(isTrackState({ version: 1, baseline: {} }), true);
  assert.equal(
    isTrackState({ version: 1, baseline: { "mod-bannerlord-2": { pubDate: 1, info: "Steam · Nexus" } } }),
    true,
  );
  assert.equal(isTrackState({ version: 1, baseline: { a: { pubDate: "1", info: "x" } } }), false);
  assert.equal(isTrackState({ version: 2, baseline: {} }), false);
});
