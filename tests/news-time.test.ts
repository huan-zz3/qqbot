/**
 * news-time.test.ts —— src/news/time.js 的 HH:MM 校验与转 cron。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

const { timeToCron, isValidTime, parseTime } = await import("../src/news/time.js");

test("timeToCron：HH:MM 转每天一次的 cron", () => {
  assert.equal(timeToCron("20:00"), "0 20 * * *");
  assert.equal(timeToCron("09:05"), "5 9 * * *");
  assert.equal(timeToCron("23:59"), "59 23 * * *");
  assert.equal(timeToCron(" 08:30 "), "30 8 * * *");
});

test("timeToCron：非法时间抛错", () => {
  for (const value of ["24:00", "9:5", "abc", "20:60", "20-00", ""]) {
    assert.equal(isValidTime(value), false, value);
    assert.throws(() => timeToCron(value), /非法时间/, value);
  }
});

test("parseTime：合法值返回时分", () => {
  assert.deepEqual(parseTime("00:00"), { hour: 0, minute: 0 });
  assert.deepEqual(parseTime("12:34"), { hour: 12, minute: 34 });
  assert.equal(parseTime("12:3"), undefined);
});
