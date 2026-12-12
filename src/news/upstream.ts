/**
 * upstream.ts —— 从 NewsNow 的 /api/s 取一个信源。
 *
 * 每次调用现读 config.news（超时/基址/源 ID 由调用方传入或现读），不在构造器缓存。
 * 双协议出口与 alert/ntfy、gen/client 一致：内网命中 dispatcherFor 时用同源 undici fetch。
 * 非 2xx、status !== "success"、JSON 解析失败、字段不符一律抛错，由调用方决定降级。
 */
import { fetch as undiciFetch } from "undici";

import { config } from "../config.js";
import { dispatcherFor } from "../proxy.js";
import type { NewsItem } from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function brief(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, " ").slice(0, 160);
}

/** 上游 pubDate 归一为毫秒：number 原样、ISO 字符串转毫秒、缺失/非法归 0。 */
export function parsePubDate(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

/** 把上游 item 规范化；字段缺失/类型不符即抛错（契约漂移要显式可见）。 */
function parseItem(value: unknown): NewsItem {
  if (!isRecord(value)) throw new Error("上游 item 不是对象");
  const { id, title, url } = value;
  if (typeof id !== "string" || !id) throw new Error("上游 item.id 非法");
  if (typeof title !== "string") throw new Error("上游 item.title 非法");
  if (typeof url !== "string" || !url) throw new Error("上游 item.url 非法");
  const pubDate = parsePubDate(value.pubDate);
  const extra = isRecord(value.extra) ? value.extra : {};
  return {
    id,
    title,
    url,
    pubDate,
    extra: {
      hover: typeof extra.hover === "string" ? extra.hover : undefined,
      info: typeof extra.info === "string" ? extra.info : undefined,
    },
  };
}

/** 取一个信源的全部 items；任何协议/结构错误都抛出。 */
export async function fetchSource(sourceId: string): Promise<NewsItem[]> {
  const base = config.news.apiUrl.trim();
  if (!base) throw new Error("NEWS_API_URL 未配置");
  const url = `${base.replace(/\/+$/, "")}/api/s?id=${encodeURIComponent(sourceId)}`;
  const init: RequestInit = { method: "GET", signal: AbortSignal.timeout(config.news.timeoutMs) };
  const dispatcher = dispatcherFor(url);

  let response: Response;
  try {
    if (dispatcher) {
      response = (await undiciFetch(url, { ...init, dispatcher } as never)) as unknown as Response;
    } else {
      response = await globalThis.fetch(url, init);
    }
  } catch (error) {
    throw new Error(`上游请求失败：${brief(error)}`);
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`上游返回 ${response.status}：${brief(text)}`);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("上游响应不是合法 JSON");
  }
  if (!isRecord(payload) || payload.status !== "success") {
    const status = isRecord(payload) ? String(payload.status) : "unknown";
    throw new Error(`上游 status=${status}`);
  }
  if (!Array.isArray(payload.items)) throw new Error("上游 items 不是数组");
  return payload.items.map(parseItem);
}
