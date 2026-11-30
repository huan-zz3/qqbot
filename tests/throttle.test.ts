import assert from "node:assert/strict";
import test from "node:test";

import { sendGapMs } from "../src/napcat/throttle.js";

// jitter=0 时无论随机数取什么，结果恒等于基础间隔。
test("jitter 为 0 时恒等于基础间隔", () => {
  assert.equal(sendGapMs(800, 0), 800);
  assert.equal(sendGapMs(800, 0, () => 1), 800);
});

// random=0 → 不加抖动。
test("random 为 0 时等于基础间隔", () => {
  assert.equal(sendGapMs(800, 400, () => 0), 800);
});

// random=1 → 抖动取满上界。
test("random 为 1 时等于基础间隔加上抖动上界", () => {
  assert.equal(sendGapMs(800, 400, () => 1), 1200);
});

// random=0.5 → 取一半抖动。
test("random 为 0.5 时等于基础间隔加一半抖动", () => {
  assert.equal(sendGapMs(800, 400, () => 0.5), 1000);
});
