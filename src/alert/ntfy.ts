/**
 * ntfy.ts —— 把一条告警推到 ntfy（手机 App 弹窗）。
 *
 * 独立 HTTP 出口、不经过 NapCat，所以 NapCat 挂了也发得出去。
 * 失败一律抛错，由调用方记日志：不重试、不降级、不伪造成功。
 */
import { fetch as undiciFetch } from "undici";

import { dispatcherFor } from "../proxy.js";

export type NtfyInput = {
  /** ntfy 服务基地址，如 https://ntfy.sh（自建改这里）。 */
  url: string;
  /** 主题名；即密码，日志永不打印。 */
  topic: string;
  /** 自建服务开了 auth 时的访问令牌。 */
  token?: string;
  title: string;
  message: string;
  /** 5 = 最高优先级（App 弹窗），3 = 默认。 */
  priority: 5 | 3;
  timeoutMs: number;
};

/**
 * 把任意 UTF-8 字符串塞进 HTTP 头值。
 *
 * undici 的 fetch 按 ByteString 校验头值，任何 >255 的码点直接抛
 * `Cannot convert argument to a ByteString ...`，所以中文标题不能原样当值。
 * 先取 UTF-8 字节再按 latin1 解码成字符串：每个字节都落在 0x00–0xFF，
 * undici 允许原样上线路由，服务端按 UTF-8 解回原文。
 */
function hdr(s: string): string {
  return Buffer.from(s, "utf8").toString("latin1");
}

/** 拼出一次 ntfy 发布的请求；不发送，便于单测。 */
export function ntfyRequest(input: NtfyInput): {
  url: string;
  init: { method: string; headers: Record<string, string>; body: string };
} {
  // 主题名必须当作路径的一段编码（可能含库不允许的字符）；末尾斜杠先剥掉避免双斜杠。
  const url = `${input.url.replace(/\/+$/, "")}/${encodeURIComponent(input.topic)}`;
  // 用请求头而不是 JSON body：本部署的 ntfy 前置反代不解析 JSON body，
  // 会把整段 JSON 当纯文本正文存下来，title / priority / tags 全部丢失
  // （Android 端拿到默认优先级 3、无标题、正文是一串 JSON，于是不弹窗）。
  // 实测改用 X-Title / X-Priority / X-Tags 请求头后服务端能正确落库。
  const headers: Record<string, string> = {
    "Content-Type": "text/plain; charset=utf-8",
    "X-Title": hdr(input.title),
    "X-Priority": String(input.priority),
    // tags 只用来给 App 一个图标：告警用警报灯，恢复用对勾。
    "X-Tags": input.priority === 5 ? "rotating_light" : "white_check_mark",
  };
  if (input.token) headers.Authorization = `Bearer ${input.token}`;
  const body = input.message;
  return { url, init: { method: "POST", headers, body } };
}

/** 发一次告警；非 2xx 抛 Error（带状态码与压空白后的响应前 120 字符）。 */
export async function pushNtfy(input: NtfyInput): Promise<void> {
  const { url, init } = ntfyRequest(input);
  const signal = AbortSignal.timeout(input.timeoutMs);
  // 双协议出口：配了代理且目标是内网时 dispatcherFor 返回 npm undici 的 Agent，
  // 它与 Node 内置 fetch 的 handler 协议不兼容（协议墙见 proxy.ts 的 directAgent 注释），
  // 必须用同源的 undici fetch 消费；其余情况用全局 fetch（公网仍走全局代理）。
  const dispatcher = dispatcherFor(url);
  const response = dispatcher
    ? await undiciFetch(url, { ...init, signal, dispatcher } as never)
    : await globalThis.fetch(url, { ...init, signal });
  if (!response.ok) {
    const text = (await response.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 120);
    throw new Error(`ntfy 返回 ${response.status} ${text}`.trim());
  }
}
