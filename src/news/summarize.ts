/**
 * summarize.ts —— 调回复模型生成导语与逐条摘要，并自行校验 JSON。
 *
 * 刻意不用 completeJson（它自带一次解析重试，与本功能「不重试」矛盾），
 * 也不传 temperature、不覆盖 maxTokens（思考型 provider 的小预算会被 reasoning 吃光）。
 * 任何失败都返回 undefined，由调用方退回纯列表并记 warn。
 */
import { config } from "../config.js";
import { completeChat } from "../llm/chat.js";
import { logger } from "../logger.js";
import { buildSummaryMessages, cleanInline, cut, type SummaryInput } from "./prompt.js";

/** 校验后的摘要结果；items/titles 的键是 1 基条目编号。 */
export type SummarizeResult = {
  intro: string;
  items: Map<number, string>;
  /** 标题的中文译名；缺省表示该条没有译名 */
  titles: Map<number, string>;
};

/** 兼容模型偶尔套一层 Markdown 围栏的情况。 */
function stripFence(content: string): string {
  return content
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
}

function brief(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, " ").slice(0, 160);
}

/** 生成摘要；失败（超时/非 2xx/解析失败/校验后无有效条目）返回 undefined。 */
export async function summarize(
  kind: "report" | "track",
  items: readonly SummaryInput[],
): Promise<SummarizeResult | undefined> {
  if (items.length === 0) return undefined;
  let content: string | null | undefined;
  try {
    const response = await completeChat(buildSummaryMessages(kind, items, config.news.llmPrompt), {
      maxTokens: config.llm.maxTokens,
      json: true,
      timeoutMs: config.news.llmTimeoutMs,
    });
    content = response.choices?.[0]?.message?.content;
  } catch (error) {
    logger.warn("[news] 摘要模型调用失败，退回纯列表", brief(error));
    return undefined;
  }
  if (typeof content !== "string" || !content.trim()) {
    logger.warn("[news] 摘要模型返回空内容，退回纯列表");
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFence(content));
  } catch {
    logger.warn("[news] 摘要模型输出不是合法 JSON，退回纯列表");
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) {
    logger.warn("[news] 摘要模型输出不是 JSON 对象，退回纯列表");
    return undefined;
  }

  const raw = parsed as { intro?: unknown; items?: unknown };
  if (!Array.isArray(raw.items)) {
    logger.warn("[news] 摘要模型输出缺少 items 数组，退回纯列表");
    return undefined;
  }
  const intro = typeof raw.intro === "string" ? cut(cleanInline(raw.intro), 120) : "";
  const summaries = new Map<number, string>();
  const titles = new Map<number, string>();
  for (const entry of raw.items) {
    if (typeof entry !== "object" || entry === null) continue;
    const item = entry as { i?: unknown; t?: unknown; s?: unknown };
    const index = item.i;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 1 || index > items.length) continue;
    if (typeof item.t === "string") {
      const titleZh = cut(cleanInline(item.t), 40);
      if (titleZh && !titles.has(index)) titles.set(index, titleZh);
    }
    if (typeof item.s !== "string") continue;
    const summary = cut(cleanInline(item.s), 80);
    if (!summary || summaries.has(index)) continue;
    summaries.set(index, summary);
  }
  if (summaries.size === 0) {
    logger.warn("[news] 摘要模型没有产出任何有效条目，退回纯列表");
    return undefined;
  }
  return { intro, items: summaries, titles };
}
