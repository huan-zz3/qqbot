/**
 * client.ts —— 文生图客户端（OpenAI 兼容 /images/generations 与 /images/edits）。
 *
 * 无构造参数；全部配置在方法内从 config.gen 现读（除 GEN_ENABLED 的工具挂载发生在
 * 启动期，其余 GEN_* 均热生效）。全局排队：reserve() 同步占位（超过 queueMax 抛
 * QueueFullError），generate() 争抢 concurrency 个执行槽位（FIFO，超出的等待）——
 * 排队等待不计入超时，只有真正发出的那次 fetch 才被 GEN_TIMEOUT_MS 包住。
 * GEN_CONCURRENCY 热生效：每次 acquire 现读，只影响新派发、不中断在途任务。
 * 无论成败 finally 都会释放名额与槽位，与显式 release() 幂等。
 *
 * 请求约定：有参考图走 multipart /images/edits（image/prompt/n/size/output_format，
 * 绝不发 image[]、mask、response_format）；无参考图走 JSON /images/generations；
 * output_compression 恒发送（配置默认 85、校验保证是 0–100 整数），model 留空不发送；
 * Authorization 仅在配了 key 时携带。
 */
import { FormData as UndiciFormData, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from "undici";

import { config } from "../config.js";
import { logger } from "../logger.js";
import { sniffMime } from "../chat/media.js";
import { dispatcherFor } from "../proxy.js";

/** 一次生图请求：完整中文画面描述 + 可选参考图。 */
export type ImageInput = { prompt: string; reference?: { bytes: Buffer; mime: string } };

/** 生图结果：图片字节与识别出的 MIME。 */
export type GeneratedImage = { bytes: Buffer; mime: string };

/** 生图队列已满：queued 为当前在途任务数（含正在导演改写、尚未出图完成的）；「在画」是面向用户的说法。 */
export class QueueFullError extends Error {
  constructor(readonly queued: number) {
    super(`（前面还有 ${queued} 张在画）`);
    this.name = "QueueFullError";
  }
}

/** 生图过程中的可预期失败（网络/非 2xx/响应形状/超限），文案可直接转告调用方。 */
export class ImageGenError extends Error {}

// output_format → MIME 约定；不在表内的格式按字节魔数（sniffMime）兜底识别。
const FORMAT_MIMES: Record<string, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  webp: "image/webp",
};

// /images/edits 端点接受的上传扩展名（OpenAI 只认 png/jpg/webp）。
const EDIT_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

/** 参考图上传文件名；未登记的 MIME 按 subtype 命名，便于在服务端拒绝时辨认。 */
function referenceFilename(mime: string): string {
  return `reference.${EDIT_EXTENSIONS[mime] ?? mime.split("/")[1] ?? "png"}`;
}

/** 无参考图时的 /images/generations JSON 请求体（model 留空不发送；output_compression 恒发送）。 */
export function buildGenerationBody(prompt: string): Record<string, unknown> {
  const gen = config.gen;
  const body: Record<string, unknown> = { prompt, n: 1, size: gen.size, output_format: gen.outputFormat };
  if (gen.model) body.model = gen.model;
  // 数字字符串规整成 Number（"080"→80）。
  body.output_compression = Number(gen.outputCompression);
  return body;
}

/** 有参考图时的 /images/edits multipart 表单（绝不发 image[]、mask、response_format）。
 * FormDataCtor 决定用哪家的 FormData：multipart 的表单类必须与最终消费它的 fetch 同源，
 * 全局 Blob 两边都识别、无需区分；返回类型保持全局 FormData（undici 实例运行时同构）。 */
export function buildEditForm(
  prompt: string,
  reference: { bytes: Buffer; mime: string },
  FormDataCtor: typeof globalThis.FormData = globalThis.FormData,
): FormData {
  const gen = config.gen;
  const form = new FormDataCtor();
  // Buffer 泛型是 ArrayBufferLike（可能为 SharedArrayBuffer），undici 的 BlobPart 只认
  // ArrayBuffer 底层；经 new Uint8Array 拷贝一次拿到 Uint8Array<ArrayBuffer>。
  form.append(
    "image",
    new Blob([new Uint8Array(reference.bytes)], { type: reference.mime }),
    referenceFilename(reference.mime),
  );
  form.append("prompt", prompt);
  form.append("n", "1");
  form.append("size", gen.size);
  form.append("output_format", gen.outputFormat);
  if (gen.model) form.append("model", gen.model);
  form.append("output_compression", String(Number(gen.outputCompression)));
  return form;
}

/** 生图客户端：每次 generate 前必须先 reserve 到名额（满了让模型改走文字回复）。 */
export class ImageGenClient {
  // 已 reserve、尚未完成的 ticket；queued 即其大小。
  private readonly active = new Set<number>();
  private nextTicket = 1;
  // 并发槽位：running 是「已授权占用槽位」的数量（被唤醒的 waiter 在续跑前就已计入），
  // 不等于正在发 fetch 的数量。acquire 永不 reject，故 generate 里它必须留在 try 外。
  private running = 0;
  private readonly waiters: Array<() => void> = [];

  /** 已 reserve、尚未完成的数量。 */
  get queued(): number {
    return this.active.size;
  }

  /** 同步占位并返回自增 ticket；在途任务总上限（含正在画的）queueMax 满了抛 QueueFullError（携带当前在途数）。 */
  reserve(): number {
    if (this.active.size >= config.gen.queueMax) throw new QueueFullError(this.active.size);
    const ticket = this.nextTicket++;
    this.active.add(ticket);
    logger.info("[gen] 入队", `#${ticket}`, `排队=${this.active.size}`);
    return ticket;
  }

  /** 归还名额（幂等）：提前放弃时调用；generate 结束也走同一路径，重复调用无副作用。 */
  release(ticket: number): void {
    this.active.delete(ticket);
  }

  /** 争一个执行槽位：满了进 FIFO 等待。契约：永不 reject（executor 只做 push），
   *  因此 generate 里必须把它放在 try 之外，否则 finally 会误减 running。 */
  private acquire(): Promise<void> {
    // 每次现读：GEN_CONCURRENCY 热生效，只影响新派发，不中断在途。
    if (this.running < config.gen.concurrency) {
      this.running++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  /** 归还槽位：热缩容时 running 可能高于新上限，只递减不派发，等在途任务自然收敛。
   *  不变式：running === 0 时 waiters 必为空。 */
  private releaseSlot(): void {
    this.running--;
    while (this.waiters.length > 0 && this.running < config.gen.concurrency) {
      this.waiters.shift()!(); // resolve 内建函数不抛；随后立即自增，无第三者插队
      this.running++;
    }
  }

  /**
   * 该 ticket 前面还有几张（用于通知文案的排队位次）：active 里 ticket 号更小的个数，含仍在
   * 导演阶段的。因此数值 ≥ 真正在发 fetch 的张数，与「前面还有 N 张在处理中」的文案一致；
   * ticket 不在队列里也返回它前面的数量。
   */
  ahead(ticket: number): number {
    let count = 0;
    for (const item of this.active) if (item < ticket) count++;
    return count;
  }

  /**
   * 生图：先争一个执行槽位（排队等待不计入超时），再发请求。
   * 无论成败都在 finally 释放 ticket 与槽位；先前已显式 release 过的，这里是无副作用的重复。
   */
  async generate(ticket: number, input: ImageInput): Promise<GeneratedImage> {
    await this.acquire(); // 永不 reject（契约见 acquire 注释）
    try {
      return await this.requestImage(ticket, input);
    } finally {
      this.active.delete(ticket);
      this.releaseSlot();
    }
  }

  /** 单次请求与响应解析；GEN_TIMEOUT_MS 只包这一段 fetch。 */
  private async requestImage(ticket: number, input: ImageInput): Promise<GeneratedImage> {
    const gen = config.gen;
    const reference = input.reference;
    const base = gen.apiBaseUrl.replace(/\/+$/, "");
    // Authorization 仅在配了 key 时携带；multipart 的 Content-Type 由 FormData 自带边界。
    const headers: Record<string, string> = {};
    if (gen.apiKey) headers.Authorization = `Bearer ${gen.apiKey}`;
    if (!reference) headers["Content-Type"] = "application/json";
    logger.info(
      "[gen] 开始",
      `#${ticket}`,
      reference ? "参考图" : "无参考图",
      `格式=${gen.outputFormat}`,
      `压缩=${gen.outputCompression}`,
      input.prompt.slice(0, 100),
    );
    const started = Date.now();
    let response: Response;
    // 内网端点（如本地生图服务）直连绕过全局代理，经代理反而连不上；公网端点
    // dispatcherFor 返回 undefined，沿用全局 fetch 与全局代理。directAgent 是 npm
    // undici 实例、与内置 fetch 的 handler 协议不兼容（见 proxy.ts），命中时必须用
    // 同源的 undici fetch 消费；undici 8 的 RequestInit/Response 与全局类型不同源
    // （FormData/BodyInit 声明差异），运行时同构，经 unknown 断言桥接（不用 any）。
    const url = reference ? `${base}/images/edits` : `${base}/images/generations`;
    const dispatcher = dispatcherFor(url);
    // multipart 表单必须与消费它的 fetch 同源：命中 dispatcher 时走 undici 8 的 fetch，
    // 其 webidl.is.FormData 按私有字段判定、不识别全局 FormData 实例（BodyInit 会退化成
    // "[object FormData]" 字符串发出），故用 UndiciFormData 构建表单；未命中分支沿用
    // 全局 FormData + 全局 fetch，与原行为逐字节一致。JSON 分支（generations）不受影响。
    const FormDataCtor = dispatcher ? (UndiciFormData as unknown as typeof globalThis.FormData) : globalThis.FormData;
    const init: RequestInit = {
      method: "POST",
      headers,
      body: reference
        ? buildEditForm(input.prompt, reference, FormDataCtor)
        : JSON.stringify(buildGenerationBody(input.prompt)),
      signal: AbortSignal.timeout(gen.timeoutMs),
    };
    try {
      if (dispatcher) {
        const undiciInit = { ...init, dispatcher } as unknown as UndiciRequestInit;
        response = (await undiciFetch(url, undiciInit)) as unknown as Response;
      } else {
        response = await fetch(url, init);
      }
    } catch (error) {
      // 网络异常（含超时中止）：message 压空白截断；不把 cause 拼进文案。
      const brief = (error as Error).message.replace(/\s+/g, " ").slice(0, 120);
      logger.warn("[gen] 失败", `#${ticket}`, brief);
      throw new ImageGenError(`生图请求失败：${brief}`);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      // 完整响应只在 debug 留档；错误文案只带压空白后的前 120 字符。
      logger.debug("[gen] 非 2xx 完整响应", `#${ticket}`, response.status, text);
      const brief = text.replace(/\s+/g, " ").slice(0, 120);
      logger.warn("[gen] 失败", `#${ticket}`, response.status, brief);
      throw new ImageGenError(`生图服务返回 ${response.status}：${brief}`);
    }
    const text = await response.text();
    // data[0].b64_json：出图接口的 b64 载荷；响应不是 JSON、缺 data、或载荷为空都算失败，
    // 带原始响应前 200 字符便于定位，绝不静默当成功。
    let payload: { data?: Array<{ b64_json?: string }> } | undefined;
    try {
      payload = JSON.parse(text) as { data?: Array<{ b64_json?: string }> };
    } catch {
      payload = undefined;
    }
    const b64 = payload?.data?.[0]?.b64_json;
    if (!b64) {
      logger.warn("[gen] 失败", `#${ticket}`, "响应缺少 data[0].b64_json");
      throw new ImageGenError(`生图响应缺少 data[0].b64_json：${text.slice(0, 200)}`);
    }
    const bytes = Buffer.from(b64, "base64");
    if (bytes.length > gen.maxBytes) {
      logger.warn("[gen] 失败", `#${ticket}`, `字节=${bytes.length} 超过上限 ${gen.maxBytes}`);
      throw new ImageGenError(`生图结果 ${bytes.length} 字节超过上限 ${gen.maxBytes}`);
    }
    // MIME：先按 output_format 约定，再按字节魔数兜底；两者都识别不出才算失败。
    const mime = FORMAT_MIMES[gen.outputFormat] ?? sniffMime(bytes);
    if (!mime) {
      logger.warn("[gen] 失败", `#${ticket}`, `output_format=${gen.outputFormat} 且魔数不可识别`);
      throw new ImageGenError(`无法识别生图结果的图片格式（output_format=${gen.outputFormat}）`);
    }
    logger.info("[gen] 完成", `#${ticket}`, `耗时=${Date.now() - started}ms`, `字节=${bytes.length}`);
    return { bytes, mime };
  }
}
