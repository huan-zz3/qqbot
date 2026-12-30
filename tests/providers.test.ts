/**
 * providers.test.ts —— src/llm/providers.js 的纯逻辑测试（不发请求）。
 *
 * 覆盖：
 * - resolveLlm：默认 deepseek；切 commandcode / opencode-go；未知 provider 抛错；
 *   空 LLM_REASONING 得 off；per-provider 端点/模型覆盖项生效且去末尾斜杠；
 * - reasoningLevelsFor：deepseek 为 off/high，opencode-go 为 off/low/high（无 medium），
 *   commandcode / local 返回全词表；
 * - 静态请求体与请求头：只有 local 带 extraBody；只有 opencode-go 带 extraHeaders；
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
  assert.deepEqual(resolved.apiKeys, []);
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
  assert.deepEqual(resolved.apiKeys, ["cc-key"]);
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
  assert.deepEqual(resolved.apiKeys, []);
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

test("extraBody：只有 local 带 strata_checkpoint=false，其余 provider 不带", () => {
  assert.deepEqual(PROVIDERS.local!.extraBody, { strata_checkpoint: false });
  assert.equal(PROVIDERS.deepseek!.extraBody, undefined);
  assert.equal(PROVIDERS.commandcode!.extraBody, undefined);
  assert.equal(PROVIDERS["opencode-go"]!.extraBody, undefined);
});

test("requiresApiKey：deepseek/commandcode/opencode-go 为 true，local 为 false", () => {
  assert.equal(PROVIDERS.deepseek!.requiresApiKey, true);
  assert.equal(PROVIDERS.commandcode!.requiresApiKey, true);
  assert.equal(PROVIDERS["opencode-go"]!.requiresApiKey, true);
  assert.equal(PROVIDERS.local!.requiresApiKey, false);
  assert.equal(resolveLlm({}).requiresApiKey, true);
});

test("空或非法的 LLM_REASONING 都按 off 处理", () => {
  assert.equal(resolveLlm({ LLM_REASONING: "" }).reasoning, "off");
  assert.equal(resolveLlm({ LLM_REASONING: "   " }).reasoning, "off");
  assert.equal(resolveLlm({ LLM_REASONING: "garbage" }).reasoning, "off");
  assert.equal(resolveLlm({ LLM_REASONING: "medium" }).reasoning, "medium");
});

test("reasoningLevelsFor：deepseek 只有 off/high；opencode-go 为 off/low/high；commandcode/local 是全词表", () => {
  assert.deepEqual(reasoningLevelsFor("deepseek"), ["off", "high"]);
  assert.deepEqual(reasoningLevelsFor("opencode-go"), ["off", "low", "high"]);
  assert.deepEqual(reasoningLevelsFor("commandcode"), [...REASONING_LEVELS]);
  assert.deepEqual(reasoningLevelsFor("local"), [...REASONING_LEVELS]);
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

test("opencode-go：默认端点/模型/密钥 env，requiresApiKey 与收图均为 true", () => {
  const resolved = resolveLlm({ LLM_PROVIDER: "opencode-go" });
  assert.equal(resolved.provider.name, "opencode-go");
  assert.equal(resolved.baseUrl, "https://opencode.ai/inference/go/openai/v1");
  assert.equal(resolved.model, "deepseek-v4.1-flash");
  assert.deepEqual(resolved.apiKeys, []);
  assert.equal(PROVIDERS["opencode-go"]!.apiKeyEnv, "OPENCODE_GO_API_KEY");
  assert.equal(resolved.requiresApiKey, true);
  assert.equal(resolved.supportsImages, true);
});

test("opencode-go 的覆盖项生效（去尾部斜杠），且不串到其它 provider", () => {
  const resolved = resolveLlm({
    LLM_PROVIDER: "opencode-go",
    OPENCODE_GO_BASE_URL: "https://opencode.ai/zen/go/v1///",
    OPENCODE_GO_MODEL: "another-model",
    OPENCODE_GO_API_KEY: "go-key",
  });
  assert.equal(resolved.baseUrl, "https://opencode.ai/zen/go/v1");
  assert.equal(resolved.model, "another-model");
  assert.deepEqual(resolved.apiKeys, ["go-key"]);
  // OPENCODE_GO_* 只作用于 opencode-go：切回 deepseek 时不应生效。
  const other = resolveLlm({ LLM_PROVIDER: "deepseek", OPENCODE_GO_MODEL: "another-model" });
  assert.equal(other.model, "deepseek-flash");
});

test("所有 provider 的 *_API_KEY 都支持多密钥解析（去重保序、大小写敏感）", () => {
  const deepseek = resolveLlm({ DEEPSEEK_API_KEY: " a, b  c\nA " });
  assert.deepEqual(deepseek.apiKeys, ["a", "b", "c", "A"]);
  const local = resolveLlm({ LLM_PROVIDER: "local", LOCAL_API_KEY: "l1，l2" });
  assert.deepEqual(local.apiKeys, ["l1", "l2"]);
  const go = resolveLlm({ LLM_PROVIDER: "opencode-go", OPENCODE_GO_API_KEY: "k1,k2" });
  assert.deepEqual(go.apiKeys, ["k1", "k2"]);
});

test("opencode-go 的 reasoningParams 用 reasoning_effort，off 翻译成 none，档位无 medium", () => {
  assert.deepEqual(PROVIDERS["opencode-go"]!.reasoningParams("off"), { reasoning_effort: "none" });
  assert.deepEqual(PROVIDERS["opencode-go"]!.reasoningParams("low"), { reasoning_effort: "low" });
  assert.deepEqual(PROVIDERS["opencode-go"]!.reasoningParams("high"), { reasoning_effort: "high" });
  assert.deepEqual(reasoningLevelsFor("opencode-go"), ["off", "low", "high"]);
});

test("extraHeaders：只有 opencode-go 带 x-opencode-session（UUID）与自定义 User-Agent", () => {
  const headers = PROVIDERS["opencode-go"]!.extraHeaders;
  assert.ok(headers);
  const session = headers["x-opencode-session"];
  assert.ok(session && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(session));
  assert.ok(headers["User-Agent"]?.includes("qqbot"));
  // 进程内稳定：两次读取同一 provider 得到同一个 session 值。
  assert.equal(PROVIDERS["opencode-go"]!.extraHeaders!["x-opencode-session"], session);
  assert.equal(PROVIDERS.deepseek!.extraHeaders, undefined);
  assert.equal(PROVIDERS.commandcode!.extraHeaders, undefined);
  assert.equal(PROVIDERS.local!.extraHeaders, undefined);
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
