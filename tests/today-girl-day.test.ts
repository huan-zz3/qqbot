/**
 * today-girl-day.test.ts —— 今日女友日切与时段归属（src/today-girl/day.ts）单元测试。
 *
 * 覆盖：4 点切日的边界（03:59:59 归前一天、04:00:00 归当天）、0 点切日与 UTC 输入的等价性、
 * 月末/年末跨界、固定 UTC 时刻的上海分钟数（期望值附推导注释）、startHour 非法抛 RangeError、
 * slotIndexOf 的闭开区间边界与越界返回 -1。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { dayKey, shanghaiMinutes, slotIndexOf } from "../src/today-girl/day.js";

/** 上海 = UTC+8（无夏令时），把上海墙钟换算成 UTC 时间戳。 */
function shanghaiUtc(year: number, month1: number, day: number, hour: number, minute: number, second: number): number {
  return Date.UTC(year, month1 - 1, day, hour - 8, minute, second);
}

test("dayKey with startHour=4: 03:59:59 belongs to previous day, 04:00:00 to current day", () => {
  // 上海 2026-11-30 03:59:59 → 减 4h → 上海 2026-11-29 23:59:59
  assert.equal(dayKey(shanghaiUtc(2026, 11, 30, 3, 59, 59), 4), "2026-11-29");
  // 上海 2026-11-30 04:00:00 → 减 4h → 上海 2026-11-30 00:00:00
  assert.equal(dayKey(shanghaiUtc(2026, 11, 30, 4, 0, 0), 4), "2026-11-30");
});

test("dayKey with startHour=0 matches the Shanghai date of the same instant", () => {
  // UTC 2026-11-29T16:00:00Z = 上海 2026-11-30 00:00 → 当天
  assert.equal(dayKey(Date.UTC(2026, 10, 29, 16, 0, 0), 0), "2026-11-30");
  // UTC 2026-11-30T00:00:00Z = 上海 2026-11-30 08:00 → 同一天
  assert.equal(dayKey(Date.UTC(2026, 10, 30, 0, 0, 0), 0), "2026-11-30");
  // UTC 2026-11-30T15:59:59Z = 上海 2026-11-30 23:59:59 → 仍是当天
  assert.equal(dayKey(Date.UTC(2026, 10, 30, 15, 59, 59), 0), "2026-11-30");
  // UTC 2026-11-30T16:00:00Z = 上海 2026-12-01 00:00 → 次日
  assert.equal(dayKey(Date.UTC(2026, 10, 30, 16, 0, 0), 0), "2026-12-01");
});

test("dayKey crosses month and year boundaries", () => {
  // 上海 2026-03-01 03:00 → 减 4h → 上海 2026-02-28 23:00
  assert.equal(dayKey(shanghaiUtc(2026, 3, 1, 3, 0, 0), 4), "2026-02-28");
  // 上海 2027-01-01 02:00 → 减 4h → 上海 2026-12-31 22:00
  assert.equal(dayKey(shanghaiUtc(2027, 1, 1, 2, 0, 0), 4), "2026-12-31");
  // 上海 2027-01-01 04:00 刚好切到新年
  assert.equal(dayKey(shanghaiUtc(2027, 1, 1, 4, 0, 0), 4), "2027-01-01");
});

test("dayKey rejects a non-integer or out-of-range startHour", () => {
  const now = shanghaiUtc(2026, 11, 30, 12, 0, 0);
  for (const bad of [-1, 24, 4.5, Number.NaN]) {
    assert.throws(() => dayKey(now, bad), RangeError);
  }
});

test("shanghaiMinutes returns the Shanghai wall clock minute of day", () => {
  // UTC 2026-11-30T10:30:00Z → 上海 18:30 → 18*60 + 30 = 1110
  assert.equal(shanghaiMinutes(Date.UTC(2026, 10, 30, 10, 30, 0)), 1110);
  // UTC 2026-11-29T16:00:00Z → 上海 2026-11-30 00:00 → 0（h23 不退化成 24）
  assert.equal(shanghaiMinutes(Date.UTC(2026, 10, 29, 16, 0, 0)), 0);
  // UTC 2026-11-30T15:59:00Z → 上海 23:59 → 23*60 + 59 = 1439
  assert.equal(shanghaiMinutes(Date.UTC(2026, 10, 30, 15, 59, 0)), 1439);
});

test("slotIndexOf uses [start, end) and returns -1 outside all slots", () => {
  const slots = [
    { startMinute: 480, endMinute: 720 },
    { startMinute: 720, endMinute: 1080 },
  ];
  assert.equal(slotIndexOf(480, slots), 0); // start 含
  assert.equal(slotIndexOf(719, slots), 0);
  assert.equal(slotIndexOf(720, slots), 1); // 上一段 end 不含，落到下一段
  assert.equal(slotIndexOf(1079, slots), 1);
  assert.equal(slotIndexOf(1080, slots), -1); // end 不含
  assert.equal(slotIndexOf(479, slots), -1);
});

test("slotIndexOf returns -1 for out-of-range or non-integer minutes without throwing", () => {
  const slots = [{ startMinute: 0, endMinute: 1440 }];
  for (const bad of [-1, 1440, 2000, 1.5, Number.NaN]) {
    assert.equal(slotIndexOf(bad, slots), -1);
  }
});
