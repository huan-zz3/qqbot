/**
 * providers.test.ts —— src/llm/providers.js 的纯逻辑测试（不发请求）。
 *
 * 覆盖：
 * - resolveLlm：默认 deepseek；切 commandcode；未知 provider 抛错；
 *   空 LLM_REASONING 得 off；per-provider 端点/模型覆盖项生效且去末尾斜杠；
 * - reasoningLevelsFor：deepseek 只有 off/high，其余 provider 返回全词表；
 * - describeLlm：只拼 provider/model/reasoning，绝不出现密钥。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_PROVIDER,
  PROVIDERS,
  REASONING_LEVELS,
  deprecatedEnvWarnings,
  describeLlm,
  reasoningLevelsFor,
  resolveLlm,
  stripTrailingSlash,
} from "../src/llm/providers.js";

test("默认 provider 是 deepseek，模型/端点/思考都取默认值", () => {
  assert.equal(DEFAULT_PROVIDER, "deepseek");
  const resolved = resolveLlm({});
  assert.equal(resolved.provider.name, "deepseek");
  assert.equal(resolved.baseUrl, "https://api.deepseek.com");
  assert.equal(resolved.model, "deepseek-flash");
  assert.equal(resolved.apiKey, "");
  assert.equal(resolved.reasoning, "off");
  assert.equal(resolved.supportsImages, true);
});

test("切到 commandcode：模型、端点、收图与密钥 env 都跟着换", () => {
  const resolved = resolveLlm({
    LLM_PROVIDER: "commandcode",
    COMMANDCODE_API_KEY: "cc-key",
    LLM_REASONING: "high",
  });
  assert.equal(resolved.provider.name, "commandcode");
  assert.equal(resolved.baseUrl, "https://api.commandcode.ai/provider/v1");
  assert.equal(resolved.model, "deepseek/deepseek-v4.1-flash");
  assert.equal(resolved.apiKey, "cc-key");
  assert.equal(resolved.reasoning, "high");
  assert.equal(resolved.supportsImages, true);
});

test("per-provider 覆盖项生效，且末尾斜杠被去掉", () => {
  const resolved = resolveLlm({
    DEEPSEEK_BASE_URL: "http://127.0.0.1:8080/v1///",
    DEEPSEEK_MODEL: "custom-model",
  });
  assert.equal(resolved.baseUrl, "http://127.0.0.1:8080/v1");
  assert.equal(resolved.model, "custom-model");
  // 覆盖项不跟 provider 漂移：切到 commandcode 时 DEEPSEEK_* 不生效。
  const other = resolveLlm({ DEEPSEEK_MODEL: "custom-model", LLM_PROVIDER: "commandcode" });
  assert.equal(other.model, "deepseek/deepseek-v4.1-flash");
});

test("未知 provider 抛错，错误信息列出可用项", () => {
  assert.throws(() => resolveLlm({ LLM_PROVIDER: "nope" }), /nope/);
  assert.throws(() => resolveLlm({ LLM_PROVIDER: "nope" }), /deepseek\/commandcode/);
});

test("local：无鉴权本地端点，默认端点/模型取 specs，apiKey 留空", () => {
  const resolved = resolveLlm({ LLM_PROVIDER: "local" });
  assert.equal(resolved.provider.name, "local");
  assert.equal(resolved.baseUrl, "http://127.0.0.1:8080/v1");
  assert.equal(resolved.model, "qwen4-35b-a3b-ud-iq4_xs");
  assert.equal(resolved.apiKey, "");
  assert.equal(resolved.requiresApiKey, false);
  assert.equal(resolved.supportsImages, true);
});

test("local 的覆盖项生效，且不串到其它 provider", () => {
  const resolved = resolveLlm({
    LLM_PROVIDER: "local",
    LOCAL_BASE_URL: "http://10.10.10.21:8080/v1/",
    LOCAL_MODEL: "another-model",
  });
  assert.equal(resolved.baseUrl, "http://10.10.10.21:8080/v1");
  assert.equal(resolved.model, "another-model");
  // LOCAL_* 只作用于 local：切到 deepseek 时不应生效。
  const other = resolveLlm({ LLM_PROVIDER: "deepseek", LOCAL_MODEL: "another-model" });
  assert.equal(other.model, "deepseek-flash");
});

test("local 的 reasoningParams 用 reasoning_effort，off 翻译成 none", () => {
  assert.deepEqual(PROVIDERS.local!.reasoningParams("off"), { reasoning_effort: "none" });
  assert.deepEqual(PROVIDERS.local!.reasoningParams("medium"), { reasoning_effort: "medium" });
  assert.deepEqual(reasoningLevelsFor("local"), [...REASONING_LEVELS]);
});

test("extraBody：只有 local 带 strata_checkpoint=false，deepseek/commandcode 不带", () => {
  assert.deepEqual(PROVIDERS.local!.extraBody, { strata_checkpoint: false });
  assert.equal(PROVIDERS.deepseek!.extraBody, undefined);
  assert.equal(PROVIDERS.commandcode!.extraBody, undefined);
});

test("requiresApiKey：deepseek/commandcode 为 true，local 为 false", () => {
  assert.equal(PROVIDERS.deepseek!.requiresApiKey, true);
  assert.equal(PROVIDERS.commandcode!.requiresApiKey, true);
  assert.equal(PROVIDERS.local!.requiresApiKey, false);
  assert.equal(resolveLlm({}).requiresApiKey, true);
});

test("空或非法的 LLM_REASONING 都按 off 处理", () => {
  assert.equal(resolveLlm({ LLM_REASONING: "" }).reasoning, "off");
  assert.equal(resolveLlm({ LLM_REASONING: "   " }).reasoning, "off");
  assert.equal(resolveLlm({ LLM_REASONING: "garbage" }).reasoning, "off");
  assert.equal(resolveLlm({ LLM_REASONING: "medium" }).reasoning, "medium");
});

test("reasoningLevelsFor：deepseek 只有 off/high，其余是全词表", () => {
  assert.deepEqual(reasoningLevelsFor("deepseek"), ["off", "high"]);
  assert.deepEqual(reasoningLevelsFor("commandcode"), [...REASONING_LEVELS]);
});

test("describeLlm 只拼 provider/model/reasoning，不含密钥", () => {
  const resolved = resolveLlm({ DEEPSEEK_API_KEY: "super-secret", LLM_REASONING: "high" });
  const text = describeLlm(resolved);
  assert.equal(text, "deepseek/deepseek-flash(reasoning=high)");
  assert.ok(!text.includes("super-secret"));
});

test("stripTrailingSlash 只剥末尾斜杠", () => {
  assert.equal(stripTrailingSlash("https://a.b/v1/"), "https://a.b/v1");
  assert.equal(stripTrailingSlash("https://a.b/v1///"), "https://a.b/v1");
  assert.equal(stripTrailingSlash("https://a.b"), "https://a.b");
});

test("reasoningParams：deepseek 用 thinking.type，commandcode 用 reasoning_effort", () => {
  assert.deepEqual(PROVIDERS.deepseek!.reasoningParams("off"), { thinking: { type: "disabled" } });
  assert.deepEqual(PROVIDERS.deepseek!.reasoningParams("high"), { thinking: { type: "enabled" } });
  assert.deepEqual(PROVIDERS.commandcode!.reasoningParams("medium"), { reasoning_effort: "medium" });
});

test("deprecatedEnvWarnings：全空返回空数组", () => {
  assert.deepEqual(deprecatedEnvWarnings({}), []);
  // 只留空白值的旧键也算未设置。
  assert.deepEqual(deprecatedEnvWarnings({ DEEPSEEK_MAX_TOKENS: "   ", GEN_DIRECTOR_API_KEY: "" }), []);
});

test("deprecatedEnvWarnings：DEEPSEEK_THINKING 指向 LLM_REASONING 并给出旧值映射", () => {
  const messages = deprecatedEnvWarnings({ DEEPSEEK_THINKING: "true" });
  assert.equal(messages.length, 1);
  assert.ok(messages[0]!.includes("DEEPSEEK_THINKING"));
  assert.ok(messages[0]!.includes("LLM_REASONING"));
  assert.ok(messages[0]!.includes("high"));
});

test("deprecatedEnvWarnings：旧密钥键只报键名，绝不带出值", () => {
  const messages = deprecatedEnvWarnings({ GEN_DIRECTOR_API_KEY: "sk-secret" });
  assert.equal(messages.length, 1);
  assert.ok(messages[0]!.includes("GEN_DIRECTOR_API_KEY"));
  assert.ok(messages[0]!.includes("LLM_PROVIDER"));
  assert.ok(!messages.join("\n").includes("sk-secret"));
});

test("deprecatedEnvWarnings：旧 max_tokens 的值被带出，让用户看见丢弃了什么", () => {
  const messages = deprecatedEnvWarnings({ DEEPSEEK_MAX_TOKENS: "50000" });
  assert.equal(messages.length, 1);
  assert.ok(messages[0]!.includes("LLM_MAX_TOKENS"));
  assert.ok(messages[0]!.includes("50000"));
});
