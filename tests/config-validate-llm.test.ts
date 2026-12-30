/**
 * config-validate-llm.test.ts —— validateConfig 的回复模型（LLM）校验规则。
 *
 * 覆盖：
 * - 默认 deepseek 不接受 medium（只允许 off/high）；
 * - 未知 provider 被拒绝；
 * - provider 缺自身密钥被拒绝；
 * - commandcode + 密钥 + medium 无 LLM 相关错误；
 * - opencode-go：缺键报错、off/low/high 通过、medium 报错并列出 off/low/high。
 *
 * 说明：config.js 在 import 时固化 env，故先设 env 再动态 import。
 * validateConfig 还会校验其它配置项，断言只 includes 目标文案、不断言整个数组为空。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

// 测试上下文：不加载本地 .env；静默日志。
process.env.NODE_TEST_CONTEXT = "1";
process.env.LOG_LEVEL = "silent";

const { config } = await import("../src/config.js");
const { validateConfig } = await import("../src/config-validate.js");

/** validateConfig 的第二个参数（媒体补全等待上限）。 */
const MEDIA_WAIT_MS = 35000;

/** 临时改 config.llm 与相关 env，跑一次校验后恢复原状。 */
function check(
  llm: Partial<typeof config.llm>,
  env: Record<string, string | undefined>,
): string[] {
  const prevLlm = { ...config.llm };
  const prevEnv = new Map<string, string | undefined>();
  try {
    Object.assign(config.llm, llm);
    for (const [key, value] of Object.entries(env)) {
      prevEnv.set(key, process.env[key]);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return validateConfig(config, MEDIA_WAIT_MS);
  } finally {
    Object.assign(config.llm, prevLlm);
    for (const [key, value] of prevEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("默认 deepseek + LLM_REASONING=medium：报错指出只能是 off/high", () => {
  const errors = check({ provider: "deepseek", reasoning: "medium" }, { LLM_PROVIDER: undefined });
  const hit = errors.find((error) => error.includes("LLM_REASONING"));
  assert.ok(hit, `未出现 LLM_REASONING 相关错误：${errors.join("；")}`);
  assert.ok(hit.includes("off/high"), `错误里应列出允许值 off/high：${hit}`);
});

test("未知 LLM_PROVIDER：报错点名 LLM_PROVIDER", () => {
  const errors = check({ provider: "nope" }, { LLM_PROVIDER: "nope" });
  assert.ok(errors.some((error) => error.includes("LLM_PROVIDER")));
});

test("commandcode 但缺少 COMMANDCODE_API_KEY：报错点名该键", () => {
  const errors = check({ provider: "commandcode" }, {
    LLM_PROVIDER: "commandcode",
    COMMANDCODE_API_KEY: undefined,
  });
  assert.ok(errors.some((error) => error.includes("COMMANDCODE_API_KEY")));
});

test("commandcode + 密钥 + LLM_REASONING=medium：无 LLM 相关错误", () => {
  const errors = check({ provider: "commandcode", reasoning: "medium" }, {
    LLM_PROVIDER: "commandcode",
    COMMANDCODE_API_KEY: "k",
  });
  const llmErrors = errors.filter((error) => error.includes("LLM_PROVIDER") || error.includes("LLM_REASONING"));
  assert.deepEqual(llmErrors, [], `不应出现 LLM 相关错误：${errors.join("；")}`);
});

test("opencode-go 但缺少 OPENCODE_GO_API_KEY：报错点名该键", () => {
  const errors = check({ provider: "opencode-go" }, {
    LLM_PROVIDER: "opencode-go",
    OPENCODE_GO_API_KEY: undefined,
  });
  assert.ok(errors.some((error) => error.includes("OPENCODE_GO_API_KEY")));
});

test("opencode-go + 密钥 + LLM_REASONING=high/low/off：无 LLM 相关错误", () => {
  for (const reasoning of ["high", "low", "off"]) {
    const errors = check({ provider: "opencode-go", reasoning }, {
      LLM_PROVIDER: "opencode-go",
      OPENCODE_GO_API_KEY: "k",
    });
    const llmErrors = errors.filter((error) => error.includes("LLM_PROVIDER") || error.includes("LLM_REASONING"));
    assert.deepEqual(llmErrors, [], `reasoning=${reasoning} 不应出现 LLM 相关错误：${errors.join("；")}`);
  }
});

test("opencode-go + 多个密钥（逗号分隔）：无 LLM 相关错误", () => {
  const errors = check({ provider: "opencode-go" }, {
    LLM_PROVIDER: "opencode-go",
    OPENCODE_GO_API_KEY: "a, b",
  });
  const llmErrors = errors.filter((error) => error.includes("LLM_PROVIDER") || error.includes("LLM_REASONING"));
  assert.deepEqual(llmErrors, [], `多密钥不应报错：${errors.join("；")}`);
});

test("opencode-go 的密钥只有分隔符（无有效 key）：报错点名 OPENCODE_GO_API_KEY", () => {
  const errors = check({ provider: "opencode-go" }, {
    LLM_PROVIDER: "opencode-go",
    OPENCODE_GO_API_KEY: " , ",
  });
  assert.ok(errors.some((error) => error.includes("OPENCODE_GO_API_KEY")));
});

test("opencode-go + 密钥 + LLM_REASONING=medium：报错并列出 off/low/high", () => {
  const errors = check({ provider: "opencode-go", reasoning: "medium" }, {
    LLM_PROVIDER: "opencode-go",
    OPENCODE_GO_API_KEY: "k",
  });
  const hit = errors.find((error) => error.includes("LLM_REASONING"));
  assert.ok(hit, `未出现 LLM_REASONING 相关错误：${errors.join("；")}`);
  assert.ok(hit.includes("off/low/high"), `错误里应列出允许值 off/low/high：${hit}`);
});

test("local 无鉴权：缺 LOCAL_API_KEY 不报错", () => {
  const errors = check({ provider: "local" }, {
    LLM_PROVIDER: "local",
    LOCAL_API_KEY: undefined,
  });
  assert.ok(!errors.some((error) => error.includes("LOCAL_API_KEY")), `不应要求 LOCAL_API_KEY：${errors.join("；")}`);
});

test("local + LLM_REASONING=medium：无 LLM 相关错误", () => {
  const errors = check({ provider: "local", reasoning: "medium" }, {
    LLM_PROVIDER: "local",
    LOCAL_API_KEY: undefined,
  });
  const llmErrors = errors.filter((error) => error.includes("LLM_PROVIDER") || error.includes("LLM_REASONING"));
  assert.deepEqual(llmErrors, [], `不应出现 LLM 相关错误：${errors.join("；")}`);
});
