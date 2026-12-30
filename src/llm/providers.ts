/**
 * providers.ts —— 「OpenAI 兼容 provider」注册表与解析（纯逻辑，可单测）。
 *
 * 为什么单独一层：回复模型、记忆整理、历史补学、生图导演都打同一种 /chat/completions，
 * 只有一个 provider、一个模型在跑。把它抽出来是为了让「换后端」只改一行 `.env`
 * （`LLM_PROVIDER`），而不是散落在各处的硬编码。
 *
 * 设计取舍：
 * - 覆盖项按 provider 分开（`DEEPSEEK_BASE_URL` / `COMMANDCODE_BASE_URL` …），不提供泛化的
 *   `LLM_BASE_URL`。否则切换 provider 时旧端点会被沿用到新 provider 上，「切一行」就不成立。
 * - 思考强度是统一词表（off/low/medium/high），各 provider 自己翻译成自己的参数：
 *   deepseek 用 `thinking.type`（只有开/关两档，故只允许 off|high），
 *   commandcode 与 local 用 `reasoning_effort`（local 的 off 翻译成 none），
 *   opencode-go 用 `reasoning_effort`（off 必须翻译成 none，档位只有 off/low/high，没有 medium）。
 *   翻译结果直接 spread 进请求体，未知字段原样透传。
 * - 本模块只读环境、不发请求、不抛除「未知 provider」之外的错；合法性校验在
 *   config-validate.ts（它负责把非法值变成启动失败或整批拒绝重载）。
 * - 绝不把 apiKey 放进任何日志文案（describeLlm 只拼 provider/model/reasoning）。
 * - 各 provider 的 `*_API_KEY` 支持逗号/空白分隔多密钥，由 `resolveLlm` 解析为 `apiKeys`，
 *   运行时轮换在 `chat.ts`，所有 provider 通用。
 * - 本模块只 import node 内置 crypto（生成 opencode-go 的会话头 UUID）与 ./keys.js
 *   （纯逻辑、无外部依赖）：config.ts 需要 import PROVIDERS 来登记键名，若这里再（经
 *   logger）间接 import config，就会形成 config ⇄ providers 的循环，`config` 顶层
 *   `buildConfig()` 会在 PROVIDERS 初始化前读它而崩。日志类辅助（warnIfNoImages）放在
 *   llm/no-images.ts。
 */
import { randomUUID } from "node:crypto";
import { parseKeys } from "./keys.js";

/** 统一的思考强度词表：provider 各自翻译成自己的参数。 */
export type ReasoningLevel = "off" | "low" | "medium" | "high";

/** 全部思考强度（顺序即文档展示顺序）。 */
export const REASONING_LEVELS = ["off", "low", "medium", "high"] as const;

/** 一个 OpenAI 兼容 provider 的静态描述（不含任何运行时值）。 */
export type ProviderSpec = {
  /** 名字，即 `LLM_PROVIDER` 的取值。 */
  name: string;
  /** 默认端点（不含末尾斜杠）。 */
  baseUrl: string;
  /** 默认模型名。 */
  model: string;
  /** 密钥所在的 env 名。 */
  apiKeyEnv: string;
  /** 端点覆盖项所在的 env 名。 */
  baseUrlEnv: string;
  /** 模型覆盖项所在的 env 名。 */
  modelEnv: string;
  /** 是否接受图像输入（决定带参考图时能不能用导演）。 */
  supportsImages: boolean;
  /** 是否必须配密钥；false 表示该后端无鉴权，缺 key 不算配置错误。 */
  requiresApiKey: boolean;
  /** 把统一思考强度翻译成该 provider 的请求体字段。 */
  reasoningParams(level: ReasoningLevel): Record<string, unknown>;
  /** 该 provider 额外需要的静态请求体字段（目前只有 local 的 strata_checkpoint）；缺省表示不带。 */
  extraBody?: Record<string, unknown>;
  /** 该 provider 允许的思考强度；缺省表示统一词表全档可用（off/low/medium/high）。 */
  reasoningLevels?: readonly ReasoningLevel[];
  /** 该 provider 额外需要的静态请求头（如 opencode-go 的 x-opencode-session / User-Agent）；缺省不带。 */
  extraHeaders?: Record<string, string>;
};

/**
 * OpenCode Go 网关强制每个请求带 `x-opencode-session`（缺了回 400 MissingSessionID），
 * 值是客户端自定的稳定 UUID。本项目 completeChat 没有会话维度，故进程内固定一个值，
 * 重启即换新值。
 */
const OPENCODE_GO_SESSION_ID = randomUUID();

/**
 * 已登记的 provider。只放真正要用的四个：
 * - deepseek：官方端点，默认模型 `deepseek-flash` 收图、只有开/关思考；
 * - commandcode：聚合端点，收图、思考强度可细分；
 * - local：无鉴权的本地 llama.cpp / llama-server 端点，收图，思考强度走 `reasoning_effort`；
 * - opencode-go：OpenCode Go 订阅网关（默认模型 `deepseek-v4.1-flash`），收图，
 *   思考走 `reasoning_effort`（off→none，仅 off/low/high），带必填的会话头与自定义 UA。
 */
export const PROVIDERS: Record<string, ProviderSpec> = {
  deepseek: {
    name: "deepseek",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-flash",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    baseUrlEnv: "DEEPSEEK_BASE_URL",
    modelEnv: "DEEPSEEK_MODEL",
    supportsImages: true,
    requiresApiKey: true,
    // DeepSeek 只有「开/关」：非 off 一律按最高档处理（词表里 deepseek 只放行 off|high）。
    reasoningParams: (level) => ({ thinking: { type: level === "off" ? "disabled" : "enabled" } }),
    reasoningLevels: ["off", "high"],
  },
  commandcode: {
    name: "commandcode",
    baseUrl: "https://api.commandcode.ai/provider/v1",
    model: "deepseek/deepseek-v4.1-flash",
    apiKeyEnv: "COMMANDCODE_API_KEY",
    baseUrlEnv: "COMMANDCODE_BASE_URL",
    modelEnv: "COMMANDCODE_MODEL",
    supportsImages: true,
    requiresApiKey: true,
    reasoningParams: (level) => ({ reasoning_effort: level }),
  },
  local: {
    name: "local",
    // llama-server 默认监听 8080；实际地址用 LOCAL_BASE_URL 覆盖。
    baseUrl: "http://127.0.0.1:8080/v1",
    model: "qwen4-35b-a3b-ud-iq4_xs",
    apiKeyEnv: "LOCAL_API_KEY",
    baseUrlEnv: "LOCAL_BASE_URL",
    modelEnv: "LOCAL_MODEL",
    supportsImages: true,
    requiresApiKey: false,
    // llama-server 用 reasoning_effort；"none" 表示关（实测 reasoning_tokens=0）。
    reasoningParams: (level) => ({ reasoning_effort: level === "off" ? "none" : level }),
    // 本部署必需字段：本地 llama-server 的 strata checkpoint 开关，固定关闭。
    extraBody: { strata_checkpoint: false },
  },
  "opencode-go": {
    name: "opencode-go",
    // OpenCode Go 订阅的 OpenAI 兼容网关（/chat/completions）；旧端点 https://opencode.ai/zen/go/v1 可用 OPENCODE_GO_BASE_URL 覆盖。
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    // 默认模型 deepseek-v4.1-flash（OpenCode Go 订阅侧默认模型）。
    model: "deepseek-v4.1-flash",
    apiKeyEnv: "OPENCODE_GO_API_KEY",
    baseUrlEnv: "OPENCODE_GO_BASE_URL",
    modelEnv: "OPENCODE_GO_MODEL",
    supportsImages: true,
    requiresApiKey: true,
    // 思考走 reasoning_effort：off 必须发 "none"（实测发 "off" 会被忽略）。
    reasoningParams: (level) => ({ reasoning_effort: level === "off" ? "none" : level }),
    // 默认模型声明档位只有 low/high/max（+ none/toggle），没有 medium。
    reasoningLevels: ["off", "low", "high"],
    // Go 网关强制 x-opencode-session（缺失回 400 MissingSessionID）；官方要求自定义 User-Agent、不用通用 SDK UA。
    extraHeaders: {
      "x-opencode-session": OPENCODE_GO_SESSION_ID,
      "User-Agent": "qqbot/0.1.0",
    },
  },
};

/** 未配置 `LLM_PROVIDER` 时的默认 provider（保持既有部署「什么都不改就照旧」）。 */
export const DEFAULT_PROVIDER = "deepseek";

/** 解析后的运行期配置：各字段都已定值，可直接用来构造客户端与拼请求体。 */
export type ResolvedLlm = {
  /** provider 的名字与静态描述。 */
  provider: ProviderSpec;
  /** 端点（已去末尾斜杠）。 */
  baseUrl: string;
  /** 模型名。 */
  model: string;
  /** 配置好的全部密钥，去重保配置顺序；未配置为空数组（由校验层报错，这里不抛）。 */
  apiKeys: string[];
  /** 统一的思考强度。 */
  reasoning: ReasoningLevel;
  /** 是否接受图像输入（= provider.supportsImages）。 */
  supportsImages: boolean;
  /** 是否必须配密钥（= provider.requiresApiKey）。 */
  requiresApiKey: boolean;
};

/** 去掉 URL 末尾的所有斜杠，避免拼出双斜杠路径。 */
export function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/**
 * 按环境变量解析出当前 provider。每次调用都现读，`/重载` 后立即生效。
 *
 * @param env 环境变量表（生产传 process.env，测试传构造对象）
 * @throws 未知 provider 名 —— 调用方须先自行确认名字合法（config-validate.ts 就是这么做的）
 */
export function resolveLlm(env: Record<string, string | undefined>): ResolvedLlm {
  const name = env.LLM_PROVIDER?.trim() || DEFAULT_PROVIDER;
  const provider = PROVIDERS[name];
  if (!provider) {
    throw new Error(`未知的 LLM_PROVIDER：${name}（可用：${Object.keys(PROVIDERS).join("/")}）`);
  }
  // 思考强度空串按 off；非法值也按 off（校验层负责报错，这里不拦）。
  const raw = env.LLM_REASONING?.trim();
  const reasoning = (REASONING_LEVELS as readonly string[]).includes(raw ?? "") ? (raw as ReasoningLevel) : "off";
  return {
    provider,
    baseUrl: stripTrailingSlash(env[provider.baseUrlEnv]?.trim() || provider.baseUrl),
    model: env[provider.modelEnv]?.trim() || provider.model,
    apiKeys: parseKeys(env[provider.apiKeyEnv]),
    reasoning,
    supportsImages: provider.supportsImages,
    requiresApiKey: provider.requiresApiKey,
  };
}

/** 某 provider 允许的思考强度：取 provider 自身的 `reasoningLevels`，未声明则用统一词表全档。 */
export function reasoningLevelsFor(providerName: string): readonly ReasoningLevel[] {
  return PROVIDERS[providerName]?.reasoningLevels ?? REASONING_LEVELS;
}

/** 一行可读摘要（进启动日志）；刻意不含密钥。 */
export function describeLlm(resolved: ResolvedLlm): string {
  return `${resolved.provider.name}/${resolved.model}(reasoning=${resolved.reasoning})`;
}

/**
 * 找出仍然留在环境里的「已删除变量」并给出改写建议。
 * 这些键**不生效**（全量重构不做旧兼容），返回它们只是为了让启动日志如实提示，
 * 避免 DEEPSEEK_MAX_TOKENS 这类值被静默丢弃、质量无声下降。
 *
 * 只在值非空（trim 后）时报；密钥类旧键只报键名，绝不带出值。
 *
 * @param env 环境变量表
 * @returns 逐条可读提示；没有旧键时为空数组
 */
export function deprecatedEnvWarnings(env: Record<string, string | undefined>): string[] {
  const warnings: string[] = [];
  const present = (key: string): string => env[key]?.trim() ?? "";

  // 有直接替代项的旧键：给出新键名，并把旧值带出来让用户看见被丢弃的是什么。
  const renamed: Array<[string, string, ((value: string) => string)?]> = [
    ["DEEPSEEK_THINKING", "LLM_REASONING", (value) => (value === "true" ? "high" : "off")],
    ["DEEPSEEK_MAX_TOKENS", "LLM_MAX_TOKENS"],
    ["DEEPSEEK_TEMPERATURE", "LLM_TEMPERATURE"],
    ["DEEPSEEK_TIMEOUT_MS", "LLM_TIMEOUT_MS"],
  ];
  for (const [oldKey, newKey, hint] of renamed) {
    const value = present(oldKey);
    if (!value) continue;
    const detail = hint ? `；旧值 ${value} 对应 ${newKey}=${hint(value)}` : `（当前 .env 里仍是旧值 ${value}）`;
    warnings.push(`${oldKey} 已删除且不再生效，请改写为 ${newKey}${detail}`);
  }

  // 导演已并入回复模型：旧导演键没有对应项；密钥类只报键名，绝不带出值。
  const directorKeys = ["GEN_DIRECTOR_BASE_URL", "GEN_DIRECTOR_API_KEY", "GEN_DIRECTOR_MODEL"];
  for (const key of directorKeys) {
    if (!present(key)) continue;
    warnings.push(
      `${key} 已删除且不再生效：导演已改为与回复模型共用 LLM_PROVIDER；要带参考图改图请把 LLM_PROVIDER 切到收图的 provider`,
    );
  }

  return warnings;
}
