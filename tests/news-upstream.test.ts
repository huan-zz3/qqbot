/**
 * news-upstream.test.ts —— src/news/upstream.js 的 parsePubDate 归一化。
 *
 * number 原样、ISO 字符串转毫秒、缺失/空串/非法字符串归 0、NaN/Infinity 归 0。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

process.env.NODE_TEST_CONTEXT = "1";
process.env.LOG_LEVEL = "silent";

const { parsePubDate } = await import("../src/news/upstream.js");

test("parsePubDate：number 原样返回", () => {
  assert.equal(parsePubDate(1700000000000), 1700000000000);
  assert.equal(parsePubDate(0), 0);
});

test("parsePubDate：ISO 字符串转毫秒", () => {
  assert.equal(parsePubDate("2026-12-05T12:00:00Z"), Date.parse("2026-12-05T12:00:00Z"));
  assert.equal(parsePubDate("2026-12-05T12:00:00+08:00"), Date.parse("2026-12-05T12:00:00+08:00"));
});

test("parsePubDate：缺失/空串/非法字符串归 0", () => {
  assert.equal(parsePubDate(undefined), 0);
  assert.equal(parsePubDate(null), 0);
  assert.equal(parsePubDate(""), 0);
  assert.equal(parsePubDate("   "), 0);
  assert.equal(parsePubDate("not a date"), 0);
});

test("parsePubDate：NaN/Infinity 归 0", () => {
  assert.equal(parsePubDate(Number.NaN), 0);
  assert.equal(parsePubDate(Number.POSITIVE_INFINITY), 0);
  assert.equal(parsePubDate(Number.NEGATIVE_INFINITY), 0);
});
