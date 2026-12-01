/**
 * config-gen-concurrency.test.ts —— validateConfig 的生图并发（GEN_CONCURRENCY）校验规则。
 *
 * 覆盖：
 * - GEN_CONCURRENCY=0：报「必须是正整数」；
 * - GEN_QUEUE_MAX=1 且 GEN_CONCURRENCY=2：报「必须 ≥」，否则并发槽位永远填不满。
 *
 * 说明：config.js 在 import 时固化 env，故先设 env 再动态 import。
 * GEN_CONCURRENCY 的校验在 `if (cfg.gen.enabled)` 内，故本文件把 GEN_ENABLED 打开并配好端点。
 * validateConfig 还会校验其它配置项，断言只 includes 目标文案、不断言整个数组为空。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

// 测试上下文：不加载本地 .env；静默日志。
process.env.NODE_TEST_CONTEXT = "1";
process.env.LOG_LEVEL = "silent";
// 生图必填项：只为了走到 concurrency 校验段，其余项不参与断言。
process.env.GEN_ENABLED = "true";
process.env.GEN_API_BASE_URL = "http://127.0.0.1:1";

const { config } = await import("../src/config.js");
const { validateConfig } = await import("../src/config-validate.js");

/** validateConfig 的第二个参数（媒体补全等待上限）。 */
const MEDIA_WAIT_MS = 35000;

/** 临时改 config.gen 的 queue/concurrency，跑一次校验后恢复原状。 */
function check(gen: Partial<typeof config.gen>): string[] {
  const prev = { ...config.gen };
  try {
    Object.assign(config.gen, gen);
    return validateConfig(config, MEDIA_WAIT_MS);
  } finally {
    Object.assign(config.gen, prev);
  }
}

test("GEN_CONCURRENCY=0：报「必须是正整数」", () => {
  const errors = check({ concurrency: 0 });
  const hit = errors.find((error) => error.includes("GEN_CONCURRENCY"));
  assert.ok(hit, `未出现 GEN_CONCURRENCY 相关错误：${errors.join("；")}`);
  assert.match(hit, /必须是正整数/);
});

test("GEN_QUEUE_MAX=1 且 GEN_CONCURRENCY=2：报「必须 ≥」", () => {
  const errors = check({ concurrency: 2, queueMax: 1 });
  const hit = errors.find((error) => error.includes("GEN_CONCURRENCY"));
  assert.ok(hit, `未出现 GEN_CONCURRENCY 相关错误：${errors.join("；")}`);
  assert.match(hit, /必须 ≥/);
});

test("GEN_CONCURRENCY=2 且 GEN_QUEUE_MAX=2：无 concurrency 相关错误", () => {
  const errors = check({ concurrency: 2, queueMax: 2 });
  assert.deepEqual(
    errors.filter((error) => error.includes("GEN_CONCURRENCY")),
    [],
    `不应出现 GEN_CONCURRENCY 相关错误：${errors.join("；")}`,
  );
});
