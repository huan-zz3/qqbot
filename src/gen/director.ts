/**
 * director.ts —— 导演 LLM：把中文风格要求与画面描述（可带参考图）改写成一段英文绘图提示词。
 *
 * 走 OpenAI 兼容的 /chat/completions；端点/密钥留空时回退 DEEPSEEK_*（DeepSeek 不支持
 * 图像输入，所以带参考图且未配 GEN_DIRECTOR_BASE_URL 时调用方应先经 shouldSkipDirector
 * 跳过导演、改用 buildFallbackPrompt）。模型必须显式配置（GEN_DIRECTOR_MODEL）。
 * 全部配置在 runDirector 内现读（热生效），不做构造期快照；失败不重试，交调用方兜底。
 */
import { fetch as undiciFetch, type RequestInit as UndiciRequestInit } from "undici";

import { config, DEFAULT_TODAY_GIRL_DIRECTOR_PROMPT } from "../config.js";
import { logger } from "../logger.js";
import { dataUrl } from "../chat/media.js";
import { dispatcherFor } from "../proxy.js";

/**
 * 一次导演改写：中文风格要求全文 + 主模型给的中文绘图提示词 + 可选参考图。
 * `tags` / `negative` 只用于今日女友路径（标签库采样的英文 tag 串与 negative）；
 * 两者都缺省时走旧的「风格要求 / 画面描述」两段模板，逐字节不变。
 */
export type DirectorInput = {
  styleText: string;
  userPrompt: string;
  reference?: { bytes: Buffer; mime: string };
  tags?: string;
  negative?: string;
};

/** 是否走今日女友的多段模板（有 tags 或 negative 任一段）。 */
function usesTaggedTemplate(input: DirectorInput): boolean {
  return Boolean(input.tags || input.negative);
}

/** 多段拼装：缺段整段消失；`descriptionLabel` 区分标题（画面描述 / 中文描述 / 画面内容）。 */
function buildSections(
  styleText: string,
  userPrompt: string,
  descriptionLabel: string,
  tags?: string,
  negative?: string,
): string {
  const parts = [`风格要求：\n${styleText}`];
  if (tags) parts.push(`英文标签：\n${tags}`);
  parts.push(`${descriptionLabel}：\n${userPrompt}`);
  if (negative) parts.push(`需要避免：\n${negative}`);
  return parts.join("\n\n");
}

/** 导演过程中的可预期失败（未配置/网络/非 2xx/响应形状/截断），文案可直接转告调用方。 */
export class DirectorError extends Error {}

/** 发给导演模型的消息（导演是独立后端，不与回复模型共用类型）。 */
export type DirectorMessage =
  | { role: "system"; content: string }
  | {
      role: "user";
      content: string | Array<{ type: "image_url"; image_url: { url: string } } | { type: "text"; text: string }>;
    };

/** 组装导演消息：system 用传入文案；user 无图是纯文本，有图是「图片块 + 文本块」数组。 */
export function buildDirectorMessages(input: DirectorInput, systemPrompt: string): DirectorMessage[] {
  // 导演只看风格与画面描述，不引入发送者/群号/消息来源。
  // 旧路径（无 tags/negative）保持原字符串逐字节不变；今日女友路径才按四段拼。
  const text = usesTaggedTemplate(input)
    ? buildSections(input.styleText, input.userPrompt, "中文描述", input.tags, input.negative)
    : `风格要求：\n${input.styleText}\n\n画面描述：\n${input.userPrompt}`;
  const user: DirectorMessage = input.reference
    ? {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: dataUrl(input.reference) } },
          { type: "text", text: `本次生图以上方附图为参考。\n\n${text}` },
        ],
      }
    : { role: "user", content: text };
  return [{ role: "system", content: systemPrompt }, user];
}

/** 首尾成对引号：英文 " ' 自配对；中文 “” ‘’ 按开闭配对。 */
const QUOTE_PAIRS: Array<[string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ["\u201C", "\u201D"],
  ["\u2018", "\u2019"],
];

/**
 * 清洗导演输出：trim → 去 Markdown 代码围栏 → 去首尾成对引号 → 连续空白压成单空格 →
 * 再去首尾空白。空结果原样返回空串（由调用方按失败处理）。
 */
export function cleanDirectorOutput(raw: string): string {
  let text = raw.trim();
  // Markdown 代码围栏：开头围栏整行（``` + 可选语言标记）吃掉，结尾围栏可带前置换行。
  if (text.startsWith("```")) {
    const firstBreak = text.indexOf("\n");
    // 无换行时开头围栏就只有 3 个反引号本身。
    text = firstBreak >= 0 ? text.slice(firstBreak + 1) : text.slice(3);
    text = text.replace(/\r?\n?[ \t]*```[ \t]*$/, "");
  }
  // 只去成对引号：单边引号可能是内容的一部分，保留。
  for (const [open, close] of QUOTE_PAIRS) {
    if (text.length >= 2 && text.startsWith(open) && text.endsWith(close)) text = text.slice(1, -1);
  }
  // 英文提示词单行即可：多行与连续空白压成单空格，最后清掉残留首尾空白。
  return text.replace(/\s+/g, " ").trim();
}

/** 导演失败时的兜底提示词：中文直拼，直接拿去生图。缺 tags/negative 时与旧两参调用逐字节一致。 */
export function buildFallbackPrompt(styleText: string, userPrompt: string, tags?: string, negative?: string): string {
  if (!tags && !negative) return `风格要求：\n${styleText}\n\n画面内容：\n${userPrompt}`;
  return buildSections(styleText, userPrompt, "画面内容", tags, negative);
}

/** 是否应跳过导演：带参考图且未配 GEN_DIRECTOR_BASE_URL（回退 DeepSeek 不收图，必 400）。 */
export function shouldSkipDirector(hasReference: boolean): boolean {
  return hasReference && !config.gen.director.baseUrl;
}

/** /chat/completions 原始响应中本模块用到的字段，其余忽略。 */
type DirectorResponse = {
  choices?: Array<{ message?: { content?: string | null }; finish_reason?: string | null }>;
};

/** 跑一次导演：把中文风格与描述改写成英文提示词；失败抛 DirectorError，不重试。 */
export async function runDirector(input: DirectorInput): Promise<string> {
  // 每次现读（热生效）；端点/密钥留空回退 DEEPSEEK_*。
  const director = config.gen.director;
  const baseUrl = (director.baseUrl || config.deepseek.baseUrl).replace(/\/+$/, "");
  const apiKey = director.apiKey || config.deepseek.apiKey;
  const model = director.model;
  if (!model) {
    logger.warn("[gen] 导演失败", "导演模型未配置（GEN_DIRECTOR_MODEL）");
    throw new DirectorError("导演模型未配置（GEN_DIRECTOR_MODEL）");
  }
  logger.info("[gen] 导演开始", input.reference ? "参考图" : "无参考图");
  // 只有今日女友路径（传了 tags/negative）换用专用 system；旧两条路径继续用 GEN_DIRECTOR_PROMPT。
  const tagged = usesTaggedTemplate(input);
  const system = tagged
    ? config.todayGirl.directorPrompt || DEFAULT_TODAY_GIRL_DIRECTOR_PROMPT
    : director.prompt;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const body = JSON.stringify({
    model,
    messages: buildDirectorMessages(input, system),
    max_tokens: director.maxTokens,
    stream: false,
  });
  let response: Response;
  // 内网导演端点直连绕过全局代理（与 gen/client.ts 同一取舍）；公网端点 dispatcherFor
  // 返回 undefined，沿用全局 fetch 与全局代理。directAgent 与内置 fetch 协议不兼容
  // （见 proxy.ts），命中时用同源的 undici fetch 消费；undici 8 的 RequestInit/Response
  // 与全局类型不同源（运行时同构），经 unknown 断言桥接（不用 any）。
  const url = `${baseUrl}/chat/completions`;
  const init: RequestInit = {
    method: "POST",
    headers,
    body,
    signal: AbortSignal.timeout(director.timeoutMs),
  };
  const dispatcher = dispatcherFor(url);
  try {
    if (dispatcher) {
      const undiciInit = { ...init, dispatcher } as unknown as UndiciRequestInit;
      response = (await undiciFetch(url, undiciInit)) as unknown as Response;
    } else {
      response = await fetch(url, init);
    }
  } catch (error) {
    // 网络异常（含超时中止）：message 压空白截断；不把 cause 拼进文案，不重试。
    const brief = (error as Error).message.replace(/\s+/g, " ").slice(0, 120);
    logger.warn("[gen] 导演失败", brief);
    throw new DirectorError(`导演请求失败：${brief}`);
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    // 完整响应只在 debug 留档；错误文案只带压空白后的前 120 字符。
    logger.debug("[gen] 导演非 2xx 完整响应", response.status, text);
    const brief = text.replace(/\s+/g, " ").slice(0, 120);
    logger.warn("[gen] 导演失败", String(response.status), brief);
    throw new DirectorError(`导演请求失败 (${response.status}): ${brief}`);
  }
  const text = await response.text();
  let parsed: DirectorResponse | undefined;
  try {
    parsed = JSON.parse(text) as DirectorResponse;
  } catch {
    parsed = undefined;
  }
  const choice = parsed?.choices?.[0];
  // 结构异常不静默：缺 choices/message（含响应不是 JSON）带原始响应前 200 字符便于定位。
  if (!choice?.message) {
    logger.warn("[gen] 导演失败", "响应缺少 choices/message", text.slice(0, 200));
    throw new DirectorError(`导演响应缺少 choices/message：${text.slice(0, 200)}`);
  }
  // 半截提示词不可用：直接失败，不截着用。
  if (choice.finish_reason === "length") {
    logger.warn("[gen] 导演失败", "输出被截断");
    throw new DirectorError("导演输出被截断");
  }
  const cleaned = cleanDirectorOutput(choice.message.content ?? "");
  if (!cleaned) {
    logger.warn("[gen] 导演失败", "清洗后输出为空");
    throw new DirectorError("导演输出为空");
  }
  // 只打改写结果片段；风格全文与完整提示词不进日志。
  logger.info(tagged ? "[gen] 导演完成（今日女友）" : "[gen] 导演完成", cleaned.slice(0, 100));
  return cleaned;
}
