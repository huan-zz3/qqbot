/**
 * chat.ts —— 回复模型的底层调用封装：聊天补全（含工具循环）、JSON 输出、原始请求。
 *
 * 为什么是这一层：
 * - 具体后端由 `LLM_PROVIDER` 决定（见 llm/providers.ts），本模块只消费 resolveLlm 的结果，
 *   自己不认得任何 provider 名；端点/模型/密钥/思考强度全部来自那一层。
 * - HTTP 交给 `openai` SDK，但刻意用 `client.post("/chat/completions")` 而不是
 *   `chat.completions.create`：body 由本模块原样构造，SDK 不做参数清洗，于是 provider 的
 *   专有字段（`thinking` / `reasoning_effort`）和响应里的 `reasoning_content` 都原样透传，
 *   请求体与手写 fetch 时逐字节一致，prompt-dump 落盘的仍是真正发出去的字节。
 * - 客户端**不做缓存**：每次请求 `new OpenAI(...)`。构造无 IO，热重载零 stale 风险。
 * - 思考强度是统一词表，各 provider 自己翻译成请求参数（`reasoningParams`）。
 * - 多密钥（所有 provider 通用）：`resolveLlm` 把 `*_API_KEY` 解析为 `apiKeys`；`completeChat`
 *   按进程内优先级顺序逐个尝试，任何失败（网络/超时/非 2xx）换下一个，成功者 move-to-front
 *   为最高优先级；配置的密钥列表变化时重置为配置顺序；全部失败抛出最后一个错误。
 *
 * 关键概念：
 * - 工具循环 chatWithTools：模型可多轮调用工具，直到给出纯文本或调用常驻「终局工具」为止；
 *   工具按「组」各自计数，每组最多提供自己上限的轮数（SEARCH_MAX_TOOL_ROUNDS /
 *   OPENCODE_MAX_TOOL_ROUNDS）；某组用满只撤该组，全部组用满仍保留终局工具，迫使模型收尾；
 * - 坑：挂了工具时，前序 assistant 回合的 reasoning_content 必须原样回传，否则接口会以 400
 *   拒绝请求（见 chatWithTools 中 assistant 消息的构造）。思考开启时这条必踩；
 * - JSON 模式 completeJson：提示词本身必须提到 JSON；模型偶尔输出畸形 JSON，失败重试一次。
 */
import OpenAI from "openai";
import { fetch as undiciFetch } from "undici";

import { config } from "../config.js";
import { errorText } from "../errors.js";
import { logger } from "../logger.js";
import { dispatcherFor } from "../proxy.js";
import { dumpPrompt } from "../prompt-dump.js";
import { maskKey, promoteKey } from "./keys.js";
import { type ResolvedLlm, resolveLlm } from "./providers.js";

/**
 * 工具额度用尽那一轮追加给模型的收尾指令（user 消息）。
 * 目的：让模型明确知道工具已不可用：无终局工具时只能纯文本作答，有终局工具时只能调用它收尾，
 * 避免它把工具调用语法（function_calls/invoke/parameter 或 <|DSML|> 标记）当作普通文本写出、
 * 进而被当消息发出去。
 * 未挂终局工具时沿用原文案；挂了终局工具则改成「只保留终局工具」。
 */
function quotaNotice(terminal?: ToolDefinition): string {
  if (terminal) {
    const name = terminal.function.name;
    return (
      `工具调用次数已用尽，本轮起只保留 ${name} 工具。请调用 ${name} 工具给出最终回复；` +
      `不要再调用 ${name} 以外的工具，也不要输出 function_calls、invoke、parameter 等标签或 <|DSML|> 之类的特殊标记。`
    );
  }
  return (
    "工具调用次数已用尽，本轮起不再提供任何工具。请不要再输出任何工具调用，包括 function_calls、" +
    "invoke、parameter 等标签或 <|DSML|> 之类的特殊标记；直接用文字回答。"
  );
}

/**
 * 某一工具组额度用尽时追加的收尾提示（user 消息）。
 * 目的：告知模型该组工具本轮起不可用，避免它继续尝试调用已撤下的工具。
 * 这条提示紧跟在上一条工具结果之后，很容易被模型读成「刚才那次失败了」，所以必须写明
 * 刚那次调用的成功与否以上一条工具结果为准、额度用尽不等于失败。文案对 search / opencode /
 * agent-client 三组都成立，不出现只属于某一组的词。挂了终局工具时提示它改用其它工具收尾。
 */
function groupExhaustedNotice(label: string, terminal?: ToolDefinition): string {
  const tail = terminal
    ? `请不要再输出对它的调用，可以改用其它工具，最终回复必须调用 ${terminal.function.name} 工具。`
    : "请不要再输出对它的调用，可以改用其它工具或用文字回答。";
  return `${label} 本轮已用完调用次数（刚才那次调用的结果见上一条工具结果，成功与否以它为准），本轮起不再提供该工具；${tail}`;
}

/** 终局调用与普通工具同轮出现时，回填给模型的合成 tool 结果（终局调用本轮不采用）。 */
function ignoredTerminalNotice(name: string): string {
  return `${name} 本轮未采用：请先等其它工具结果返回，再单独调用 ${name}。`;
}

/** 模型请求调用工具的动作（OpenAI 兼容格式）；arguments 是 JSON 字符串，需先解析。 */
export type ToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

/**
 * 多模态内容块：图片用 image_url（URL 或 data URL），文本用 text。
 * user 消息允许是这种数组，导演带参考图时就走它。
 */
export type ChatContentPart =
  | { type: "image_url"; image_url: { url: string } }
  | { type: "text"; text: string };

/**
 * 发给 /chat/completions 的消息联合类型（OpenAI 兼容）。
 * - user 的 content 可以是纯文本，也可以是内容块数组（带图时）；
 * - tool 消息通过 tool_call_id 与对应 assistant 消息的 tool_calls 一一对应；
 * - assistant 的 reasoning_content 在挂了工具时必须原样回传（见 chatWithTools）。
 */
export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ChatContentPart[] }
  | { role: "assistant"; content: string | null; reasoning_content?: string; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

/** 工具定义：函数名、给模型看的描述、参数的 JSON Schema。 */
export type ToolDefinition = {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
};

/**
 * 工具执行函数：接收已解析的参数对象，返回给模型的字符串结果。
 * 约定：实现方（runTool）保证它不抛出——异常会被转成字符串交给模型自行纠错。
 */
export type ToolHandler = (args: Record<string, unknown>) => Promise<string>;

/** 工具 = 给模型的定义 + 本地执行函数。 */
export type Tool = { definition: ToolDefinition; handler: ToolHandler };

/**
 * 工具组：一组共享同一轮数预算的工具。不同组各自独立计轮——某组用满只撤该组，
 * 不影响其它组。搜索后端暴露的全部 MCP 工具归为一组，opencode 工具自成一组。
 * - name：日志用短名；
 * - label：逐组耗尽提示里的中文名；
 * - maxRounds：该组最多被调用几轮（非正表示不提供该组）。
 */
export type ToolGroup = {
  name: string;
  label: string;
  tools: Tool[];
  maxRounds: number;
};

/** /chat/completions 原始响应中本模块用到的字段，其余忽略。 */
export type CompletionResponse = {
  choices?: Array<{
    message?: { content?: string | null; reasoning_content?: string; tool_calls?: ToolCall[] };
    finish_reason?: string;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_cache_hit_tokens?: number };
};

/** completeChat() 的可选参数：本轮工具、输出上限、是否 JSON 模式、采样温度、超时。 */
export type CompleteOptions = {
  tools?: ToolDefinition[];
  maxTokens?: number;
  json?: boolean;
  temperature?: number;
  timeoutMs?: number;
};

/** 无鉴权后端用的占位密钥：只为满足 openai SDK「apiKey 不能为空串」的构造要求。 */
const KEYLESS_API_KEY = "sk-no-key";

/**
 * 多密钥的进程内优先级状态：仅进程内存，非重启持久化。
 * `configured` 是配置的密钥列表（去重保序），`order` 是当前尝试顺序（成功者被提前）。
 * 配置列表变化时重置为配置顺序；move-to-front 避免每次请求先撞已用尽的密钥。
 */
type KeyOrderState = { configured: string[]; order: string[] };
const keyOrders = new Map<string, KeyOrderState>();

function sameKeys(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

/** 取某 provider 当前的尝试顺序；配置列表变化时重置为配置顺序。 */
function keyOrderFor(providerName: string, configured: readonly string[]): string[] {
  const previous = keyOrders.get(providerName);
  if (previous && sameKeys(previous.configured, configured)) return [...previous.order];
  const state: KeyOrderState = { configured: [...configured], order: [...configured] };
  keyOrders.set(providerName, state);
  return [...state.order];
}

/** 记录某密钥成功：仅当状态仍对应同一份配置列表时，把它提升到队首。 */
function rememberKeySuccess(providerName: string, configured: readonly string[], used: string): void {
  const state = keyOrders.get(providerName);
  if (!state || !sameKeys(state.configured, configured)) return;
  state.order = promoteKey(state.order, used);
}

/**
 * 给 SDK 用的 fetch：双协议包装。
 *
 * 为什么需要它：npm undici 的 Agent 不能塞进 Node 内置 fetch（协议墙见 proxy.ts 的
 * directAgent 注释）。配了代理且目标是内网时 dispatcherFor 会返回那个 Agent，此时必须用
 * 同源的 undici fetch 消费；其余情况转发给**当次**的 globalThis.fetch——刻意不持有引用，
 * 否则测试替换 globalThis.fetch 的桩不会生效。
 */
const llmFetch: typeof fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const dispatcher = dispatcherFor(url);
  if (dispatcher) {
    // 命中内网直连：换 undici fetch 消费该 dispatcher。undici 8 的 RequestInit/Response
    // 与全局类型不同源（运行时同构），经 unknown 断言桥接（不用 any）。
    const undiciInit = { ...(init ?? {}), dispatcher } as unknown;
    return (await undiciFetch(input as never, undiciInit as never)) as unknown as Response;
  }
  return globalThis.fetch(input, init);
};

/**
 * 用单个密钥发起一次非流式的 /chat/completions 请求并返回原始响应（已解析 JSON）。
 * 只负责构造客户端、发请求与基础错误处理，不解析业务语义、不重试。
 */
async function postOnce(
  llm: ResolvedLlm,
  apiKey: string,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<CompletionResponse> {
  const client = new OpenAI({
    // openai SDK 要求 apiKey 非空串（空串会抛 Missing credentials）。无鉴权的本地后端
    // （requiresApiKey=false）给一个占位值，服务端不校验；需要密钥的 provider 由
    // config-validate 保证 apiKeys 非空。
    apiKey,
    baseURL: llm.baseUrl,
    // provider 静态请求头，opencode-go 的 x-opencode-session / User-Agent 由此注入。
    defaultHeaders: llm.provider.extraHeaders,
    // SDK 默认重试 2 次、超时 10 分钟，都必须覆盖，否则与手写 fetch 的行为漂移。
    maxRetries: 0,
    timeout: timeoutMs,
    fetch: llmFetch,
  });
  try {
    return await client.post<CompletionResponse>("/chat/completions", { body });
  } catch (error) {
    // 非 2xx 一律是 SDK 的 APIError（带 .status）；网络异常等其它错误原样抛出。
    if (error instanceof OpenAI.APIError) {
      const brief = error.message.replace(/\s+/g, " ").slice(0, 500);
      throw new Error(`LLM 请求失败 (${error.status ?? "?"}): ${brief}`);
    }
    throw error;
  }
}

/**
 * 发起一次非流式的 /chat/completions 请求并返回原始响应（已解析 JSON）。
 * 只负责拼装请求与基础错误处理，不解析业务语义、不重试。
 *
 * 多密钥（所有 provider 通用）：配置了多个密钥时按进程内优先级顺序逐个尝试，失败换下一个，
 * 成功者提升为最高优先级；全部失败抛出最后一个错误。
 *
 * body 由本模块自己构造并经 `client.post` 原样发出：SDK 不做参数清洗，provider 专有字段
 * 全部透传；`dumpPrompt` 记录的也就是这份 body。
 *
 * @param messages 完整对话上下文
 * @param opts maxTokens 默认取 config.llm.maxTokens；未传 temperature 时不提交该字段
 * @returns 原始响应（由调用方读取 choices / usage）
 */
export async function completeChat(
  messages: ChatMessage[],
  opts: CompleteOptions = {},
): Promise<CompletionResponse> {
  const { maxTokens = config.llm.maxTokens, json = false, temperature, timeoutMs, tools = [] } = opts;
  // 每次现解析 + 每次新建客户端：热重载零 stale 风险，构造无 IO（不做缓存）。
  const llm = resolveLlm(process.env);
  // body 的 key 顺序即服务端收到的顺序（SDK 的 FallbackEncoder 是裸 JSON.stringify，不重排）。
  // messages 每批都变，放最后让前面所有静态段（model/tools/response_format…）可命中前缀缓存。
  const body: Record<string, unknown> = { model: llm.model };
  // 可选字段按需提交，避免给服务端发送无意义的默认值。
  if (tools.length > 0) body.tools = tools;
  if (json) body.response_format = { type: "json_object" };
  if (temperature !== undefined) body.temperature = temperature;
  body.max_tokens = maxTokens;
  body.stream = false;
  // 思考强度由 provider 翻译成自己的参数（deepseek: thinking.type / commandcode: reasoning_effort）。
  Object.assign(body, llm.provider.reasoningParams(llm.reasoning));
  // provider 专有的静态字段（local 的 strata_checkpoint 等）；同样必须在 messages 之前。
  Object.assign(body, llm.provider.extraBody ?? {});
  body.messages = messages;

  // 调试落盘：目录未配置时为空操作，失败不影响请求。只落一次，不随密钥重试重复写。
  dumpPrompt("llm", body);

  // 候选密钥：有配置密钥时按当前优先级顺序；无鉴权后端用占位值；requiresApiKey=true 且缺 key
  // 由 config-validate 拦，运行期传 "" 触发 SDK 原有错误。
  const hasConfiguredKeys = llm.apiKeys.length > 0;
  const candidates = hasConfiguredKeys
    ? keyOrderFor(llm.provider.name, llm.apiKeys)
    : [llm.provider.requiresApiKey ? "" : KEYLESS_API_KEY];
  const requestTimeoutMs = timeoutMs ?? config.llm.timeoutMs;

  let lastError: unknown;
  for (let i = 0; i < candidates.length; i++) {
    const key = candidates[i]!;
    try {
      const response = await postOnce(llm, key, body, requestTimeoutMs);
      if (hasConfiguredKeys) rememberKeySuccess(llm.provider.name, llm.apiKeys, key);
      if (i > 0) {
        logger.info(`[llm] ${llm.provider.name}/${llm.model} 密钥 ${maskKey(key)} 成功，提升为最高优先级`);
      }
      return response;
    } catch (error) {
      lastError = error;
      if (candidates.length > 1) {
        logger.warn(
          `[llm] ${llm.provider.name}/${llm.model} 密钥 ${maskKey(key)} 请求失败${
            i < candidates.length - 1 ? "，改用下一个密钥" : ""
          }：${errorText(error)}`,
        );
      }
    }
  }
  if (lastError === undefined) throw new Error("LLM 未配置任何密钥");
  throw lastError;
}

/**
 * 运行工具循环，直到模型给出文本回复或调用终局工具。工具按「组」各自独立计轮。
 *
 * 每轮先把「未用满上限」的组里的工具、以及终局工具（若提供，永不耗尽）挂给模型；
 * 模型返回 tool_calls 时并行执行普通工具、按原顺序回填，并把本轮命中的组各计一轮，
 * 再进入下一轮。终局工具命中即结束循环，把解析后的参数交回调用方。
 *
 * 额度提示：
 * - 未全部用尽时，某组刚用满会追加一条 user 提示，告知该组工具本轮起不可用；
 * - 全部用尽时，追加一条 user 收尾指令：无终局工具要求纯文本作答，有终局工具要求调用它收尾。
 *   收尾轮为真正的最后一轮：若模型仍返回普通工具调用，不再执行，直接取其文本内容收尾。
 *
 * 终局语义（顺序很重要）：
 * - 本轮只有终局调用（没有可执行的普通调用）→ 立即采用第一个终局调用的参数并返回；
 * - 终局调用与可执行普通调用同轮 → 忽略终局（不解析参数），执行普通工具，给每个被忽略的
 *   终局调用回填一条合成 tool 消息，继续下一轮；
 * - 无终局调用 → 与旧逻辑一致。
 *
 * 终止性：每轮若不返回，则至少有一个可执行的非终局调用，必然让某个可用组 used +1；
 * 终局调用或无调用直接返回，故总轮数受各组上限之和约束。
 *
 * 注意：挂了工具时，前序 assistant 回合的 reasoning_content 必须原样回传，否则会 400，
 * 因此 assistant 消息会保留该字段。
 *
 * @param initial 初始对话消息
 * @param groups 本次可用的工具组（各组独立计轮）；缺省/空表示不挂工具组
 * @param terminal 常驻终局工具定义：命中即结束循环，不参与任何组的额度计数
 * @returns text 为最终文本（trim 后可能为空串）；terminalArgs 为被采用的终局调用参数
 */
export async function chatWithTools(
  initial: ChatMessage[],
  groups: ToolGroup[] = [],
  terminal?: ToolDefinition,
): Promise<{ text: string; terminalArgs?: Record<string, unknown> }> {
  const terminalName = terminal?.function.name;
  // 复制一份，避免在循环中改动调用方传入的数组。
  const messages = [...initial];
  // 所有组内工具按函数名索引，供 runTool 派发（终局工具无 handler，不在此表）。
  const byName = new Map(groups.flatMap((group) => group.tools).map((tool) => [tool.definition.function.name, tool]));
  // 是否「曾经挂过工具」（有工具且上限为正）：决定全部用尽时是否注入收尾指令。
  const hadTools = groups.some((group) => group.tools.length > 0 && group.maxRounds > 0);
  // 逐组运行时状态：已用轮数 + 是否已发过该组耗尽的提示。
  const state = groups.map((group) => ({ group, used: 0, noticed: false }));
  // 全部用尽的收尾指令只注入一次。
  let finalNoticeSent = false;

  // 无轮次上限，靠逐组计数推进循环终止。
  for (;;) {
    // 可提供组：未用满上限且确实有工具。
    const available = state.filter((s) => s.used < s.group.maxRounds && s.group.tools.length > 0);
    // 全部组都用满（或本来就没挂工具组）。
    const allExhausted = available.length === 0;

    if (allExhausted) {
      // 曾经挂过工具才注入收尾指令；本来就没工具的普通调用无需干预。
      if (!finalNoticeSent && hadTools) {
        finalNoticeSent = true;
        messages.push({ role: "user", content: quotaNotice(terminal) });
        logger.info(
          `[llm] 全部工具组额度用尽（${describeState(state)}），${
            terminal ? `要求模型调用 ${terminal.function.name} 收尾` : "要求模型纯文本作答"
          }`,
        );
      }
    } else {
      // 逐组提示：某组刚用满、尚未提示过，注入一条「该组不可用」的提示。
      for (const s of state) {
        if (s.used >= s.group.maxRounds && s.group.tools.length > 0 && s.group.maxRounds > 0 && !s.noticed) {
          s.noticed = true;
          messages.push({ role: "user", content: groupExhaustedNotice(s.group.label, terminal) });
          logger.info(`[llm] ${s.group.name} 工具组额度用尽（${s.used}/${s.group.maxRounds}），不再提供该组工具`);
        }
      }
    }

    // 终局工具始终挂载（含所有组都耗尽的分支）：它是唯一还挂着的工具。
    const offerTools = [
      ...available.flatMap((s) => s.group.tools.map((tool) => tool.definition)),
      ...(terminal ? [terminal] : []),
    ];
    const result = await completeChat(messages, { tools: offerTools, temperature: config.llm.temperature });
    const message = result.choices?.[0]?.message;
    // choices / message 缺失说明响应异常。
    if (!message) throw new Error("LLM 返回为空");
    // 每轮记录可用组、finish_reason 与 token 用量，便于调参和排查。
    logger.debug(
      `[llm] available=[${describeState(available)}] finish=${result.choices?.[0]?.finish_reason} usage=${JSON.stringify(result.usage)}`,
    );

    const text = message.content?.trim() ?? "";
    const calls = message.tool_calls ?? [];
    // 没有工具调用即本轮结束，返回文本。
    if (calls.length === 0) return { text };

    // 拆分终局调用与其余调用；未提供终局工具时全部归入 others。
    const terminalCalls = terminalName ? calls.filter((call) => call.function.name === terminalName) : [];
    const others = terminalName ? calls.filter((call) => call.function.name !== terminalName) : calls;

    // 可执行调用 = others 中命中可提供组的调用；其余（已用尽组、未注册工具）本轮不真正执行。
    const availableNames = new Set(
      available.flatMap((s) => s.group.tools.map((tool) => tool.definition.function.name)),
    );
    const executable = others.filter((call) => availableNames.has(call.function.name));

    // 终局调用与普通工具同轮：忽略终局（不解析参数），稍后回填合成 tool 消息。
    if (terminalCalls.length > 0 && executable.length > 0) {
      logger.warn(
        `[llm] 本轮同时出现 ${terminalCalls.length} 个终局调用与 ${executable.length} 个普通调用，忽略终局调用，先执行普通工具`,
      );
      const assistant: ChatMessage = { role: "assistant", content: message.content ?? "" };
      // reasoning_content 必须原样保留：挂了工具时接口会校验前序回合的该字段。
      if (message.reasoning_content) assistant.reasoning_content = message.reasoning_content;
      assistant.tool_calls = calls;
      messages.push(assistant);
      const results = await Promise.all(
        calls.map((call) => {
          if (call.function.name === terminalName) return Promise.resolve(ignoredTerminalNotice(terminalName!));
          if (availableNames.has(call.function.name)) return runTool(byName, call);
          logger.warn(`[llm] 忽略对不可用工具 ${call.function.name} 的调用（已用尽或未提供）`);
          return Promise.resolve(`${call.function.name} 本轮不可用（该工具的额度已用尽或未提供）`);
        }),
      );
      // Promise.all 保序，results 与 calls 一一对应；按原顺序回填 tool 消息。
      calls.forEach((call, index) => messages.push({ role: "tool", tool_call_id: call.id, content: results[index]! }));

      // 本轮命中的可提供组各计一轮（终局调用不计）。
      const usedNames = new Set(executable.map((call) => call.function.name));
      for (const s of available) {
        if (s.group.tools.some((tool) => usedNames.has(tool.definition.function.name))) s.used += 1;
      }
      continue;
    }

    // 只有终局调用（没有可执行普通调用）：在一切收尾 return 之前采用第一个，立即返回。
    if (terminalCalls.length > 0 && executable.length === 0) {
      const [adopted, ...ignored] = terminalCalls;
      if (ignored.length > 0) {
        logger.warn(`[llm] 同一轮返回 ${terminalCalls.length} 个终局调用，仅采用第一个，忽略其余 ${ignored.length} 个`);
      }
      // 终局工具没有 handler、不经过 runTool，故在此记一条参数摘要（正文很长，不打印全文）。
      const args = parseTerminalArgs(adopted!);
      logger.info(`[tool] ${adopted!.function.name} ${args ? terminalSummary(args) : "参数解析失败"}`);
      return { text, terminalArgs: args };
    }

    // 以下为无终局调用的原有逻辑。

    // 全部组已用尽：忽略模型返回的工具调用（额度已尽），直接取其文本内容收尾。
    if (allExhausted) {
      logger.warn(`[llm] 全部工具组额度已用尽，忽略模型返回的 ${calls.length} 个工具调用`);
      return { text };
    }

    // 本轮没有任何可执行调用：无法推进任何组的计数，直接收尾以保证循环终止。
    if (executable.length === 0) {
      logger.warn(
        `[llm] 本轮工具调用均不属于可用工具组，直接收尾：${calls.map((call) => call.function.name).join(", ")}`,
      );
      return { text };
    }

    const assistant: ChatMessage = { role: "assistant", content: message.content ?? "" };
    // reasoning_content 必须原样保留：挂了工具时接口会校验前序回合的该字段。
    if (message.reasoning_content) assistant.reasoning_content = message.reasoning_content;
    assistant.tool_calls = calls;
    messages.push(assistant);
    // 并行执行本轮全部调用：可执行的真正派发，其余返回「不可用」文本以保持 assistant/tool 配对完整。
    const results = await Promise.all(
      calls.map((call) => {
        if (availableNames.has(call.function.name)) return runTool(byName, call);
        logger.warn(`[llm] 忽略对不可用工具 ${call.function.name} 的调用（已用尽或未提供）`);
        return Promise.resolve(`${call.function.name} 本轮不可用（该工具的额度已用尽或未提供）`);
      }),
    );
    // Promise.all 保序，results 与 calls 一一对应；按原顺序回填 tool 消息。
    calls.forEach((call, index) => messages.push({ role: "tool", tool_call_id: call.id, content: results[index]! }));

    // 本轮命中的可提供组各计一轮。
    const usedNames = new Set(executable.map((call) => call.function.name));
    for (const s of available) {
      if (s.group.tools.some((tool) => usedNames.has(tool.definition.function.name))) s.used += 1;
    }
  }
}

/**
 * 解析终局调用的参数：JSON.parse 失败只记 warn 并返回 undefined（不抛错、不中断调用方）。
 */
function parseTerminalArgs(call: ToolCall): Record<string, unknown> | undefined {
  try {
    return JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
  } catch (error) {
    logger.warn(`[llm] 终局调用 ${call.function.name} 的参数不是合法 JSON，忽略：${(error as Error).message}`);
    return undefined;
  }
}

/** 把一组运行时状态拼成 `name used/max` 列表，供日志展示。 */
function describeState(state: Array<{ group: ToolGroup; used: number }>): string {
  if (state.length === 0) return "";
  return state.map((s) => `${s.group.name} ${s.used}/${s.group.maxRounds}`).join(", ");
}

/**
 * JSON 模式补全：提示词本身必须提到 JSON；模型偶尔输出畸形 JSON，解析失败重试一次。
 *
 * @param system 系统提示词
 * @param user 用户提示词
 * @param maxTokens 输出上限，默认 2000
 * @returns 解析后的 JSON 值（具体形状由提示词约定）
 */
export async function completeJson(system: string, user: string, maxTokens = 2000): Promise<unknown> {
  const messages: ChatMessage[] = [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
  for (let attempt = 0; ; attempt++) {
    const result = await completeChat(messages, { maxTokens, json: true });
    try {
      return JSON.parse(result.choices?.[0]?.message?.content ?? "");
    } catch (error) {
      // 重试一次仍解析失败，把解析错误抛给调用方。
      if (attempt >= 1) throw error;
      logger.debug("[llm] JSON 解析失败，重试");
    }
  }
}

/**
 * 执行一次工具调用：按名派发、解析 JSON 参数，并把一切异常转成字符串结果返回给模型。
 * 未知工具、参数非法、处理器抛错都不会中断工具循环——模型会看到错误文本并自行纠正。
 *
 * 只处理普通（有 handler 的）工具；终局工具不在 byName 里，其参数在采纳处单独记摘要。
 */
async function runTool(byName: Map<string, Tool>, call: ToolCall): Promise<string> {
  const tool = byName.get(call.function.name);
  // 未注册的工具名直接反馈给模型。
  if (!tool) return `未知工具: ${call.function.name}`;
  let args: Record<string, unknown>;
  try {
    // arguments 是 JSON 字符串；为空时按空对象处理。
    args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
  } catch {
    return "工具参数不是合法 JSON";
  }
  try {
    logger.info(`[tool] ${call.function.name} ${JSON.stringify(args)}`);
    return await tool.handler(args);
  } catch (error) {
    // 处理器抛错时只记 warn，错误文本作为工具结果交给模型。
    logger.warn(`[tool] ${call.function.name} 失败:`, (error as Error).message);
    return `工具调用失败: ${(error as Error).message}`;
  }
}

/** 终局工具参数的日志摘要：正文长度 + 表情 id 列表，避免把整条回复打进日志。 */
function terminalSummary(args: Record<string, unknown> | undefined): string {
  const text = typeof args?.text === "string" ? args.text : "";
  const stickers = Array.isArray(args?.stickers) ? args.stickers : [];
  return `text=${text.length}字 stickers=[${stickers.join(", ")}]`;
}
