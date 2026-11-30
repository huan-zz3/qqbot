/**
 * today-girl-quota.test.ts —— TODAY_GIRL_QUOTA 解析（src/today-girl/quota.ts）单元测试。
 *
 * 覆盖：合法解析（含 24:00 终点、可选空格、空串）、重叠/乱序/越界/非数字/count 非法/空段，
 * 以及错误信息点名冲突或非法段。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { parseQuota, QuotaError } from "../src/today-girl/quota.js";

/** 断言 fn 抛 QuotaError，且消息包含给定的每个子串。 */
function assertQuotaError(fn: () => unknown, ...parts: string[]): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof QuotaError, `应抛 QuotaError，实际是：${error}`);
    for (const part of parts) {
      assert.ok((error as Error).message.includes(part), `错误信息缺「${part}」：${(error as Error).message}`);
    }
    return true;
  });
}

test("parseQuota parses valid slots, keeping labels and computed minutes", () => {
  assert.deepEqual(parseQuota("08:00-12:00:3,12:00-18:00:3"), [
    { startMinute: 480, endMinute: 720, count: 3, label: "08:00-12:00" },
    { startMinute: 720, endMinute: 1080, count: 3, label: "12:00-18:00" },
  ]);
  // 24:00 = 1440；空格与 count 前导零都允许
  assert.deepEqual(parseQuota(" 00:00-24:00:01 "), [
    { startMinute: 0, endMinute: 1440, count: 1, label: "00:00-24:00" },
  ]);
  // 空串/纯空白视为未配置
  assert.deepEqual(parseQuota(""), []);
  assert.deepEqual(parseQuota("   "), []);
});

test("parseQuota rejects overlapping slots and names both segments", () => {
  assertQuotaError(() => parseQuota("08:00-13:00:3,12:00-18:00:3"), "08:00-13:00", "12:00-18:00");
});

test("parseQuota rejects out-of-order slots", () => {
  assertQuotaError(() => parseQuota("12:00-18:00:3,08:00-12:00:3"), "升序");
});

test("parseQuota rejects out-of-range hours and minutes", () => {
  assertQuotaError(() => parseQuota("24:00-25:00:1"), "越界");
  assertQuotaError(() => parseQuota("08:60-09:00:1"), "越界");
  assertQuotaError(() => parseQuota("08:00-24:30:1"), "24");
});

test("parseQuota rejects empty or inverted ranges", () => {
  assertQuotaError(() => parseQuota("08:00-08:00:1"), "空");
  assertQuotaError(() => parseQuota("09:00-08:00:1"), "空");
});

test("parseQuota rejects non-numeric or malformed segments", () => {
  assertQuotaError(() => parseQuota("8:00-12:00:3"), "格式非法");
  assertQuotaError(() => parseQuota("08:00-12:00"), "格式非法");
  assertQuotaError(() => parseQuota("08:00-12:00:abc"), "格式非法");
  assertQuotaError(() => parseQuota("08:00~12:00:3"), "格式非法");
});

test("parseQuota rejects negative or fractional counts", () => {
  assertQuotaError(() => parseQuota("08:00-12:00:-1"), "格式非法");
  assertQuotaError(() => parseQuota("08:00-12:00:1.5"), "格式非法");
});

test("parseQuota rejects empty segments", () => {
  assertQuotaError(() => parseQuota("08:00-12:00:3,,12:00-18:00:3"), "空段");
  assertQuotaError(() => parseQuota("08:00-12:00:3,"), "空段");
});
