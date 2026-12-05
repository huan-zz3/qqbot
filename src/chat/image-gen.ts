/**
 * image-gen.ts —— 生图工具：把模型的 generate_image 调用接成
 * 「校验 → 占位 → 通知 →（可选）参考图下载 → 导演改写 → 出图 → 回调」的完整流程。
 *
 * 与其它模块的分工：
 * - 参考图来源：模型可见上下文窗口（runtime.reply() 的 records）里的两类图——
 *   ① 各条消息的 ChatRecord.media（群友发来的图片/表情包；NotRainMeow 下商城表情是 image+emoji_id，
 *      可入内，gif 仍会被参考图下载拒绝；由消息解析层填充），
 *   ② bot 自己生成并发出过的 ChatRecord.generated（进程内存字节，含旁路模块写的影子记录）；
 *   上一批的图也在清单内，不限本批；
 * - 出图后端：gen/client.ts（全局排队，reserve/ahead/release/generate）；
 * - 风格库：gen/styles.ts（names/list/read；list 的简介写进 style 参数说明，read 的正文交给导演；
 *   目录或文件格式异常时抛 StyleError）；
 * - 导演改写：gen/director.ts（中文风格+描述 → 英文提示词；失败回退中文直拼）。
 *
 * 工具实例每批重建（参考图清单不同），闭包 claimed 保证同一实例只画一张：
 * 参数校验失败不占位（紧接着的合法调用仍可执行）；占位之后的失败（下载/导演/出图）
 * 也不让位——本批就这一张。handler 约定不抛错：任何失败都转成「生图失败：…」文本
 * 交回模型自行调整。
 */
import { config } from "../config.js";
import { logger } from "../logger.js";
import type { Tool } from "../llm/chat.js";
import { buildFallbackPrompt, runDirector, shouldSkipDirector } from "../gen/director.js";
import type { StyleInfo } from "../gen/styles.js";
import type { ChatRecord } from "./history.js";
import { downloadImage } from "./media.js";

/** 一张可作参考图的图：群友发来的图片/表情包（url 下载）或 bot 自己生成过的图（进程内存字节）。 */
export type Reference =
  | {
      index: number;
      label: "图片" | "表情包";
      url: string;
      /** 来源消息记录（用它的 name 展示「来自 某人 的图片」）。 */
      record: ChatRecord;
    }
  | {
      index: number;
      label: "你之前生成的图片";
      bytes: Buffer;
      mime: string;
      /** 来源消息记录（bot 自己的记录；note 用于清单里的「内容：…」）。 */
      record: ChatRecord;
    };

/** 一次成功生图的产物：图片字节 + 导演最终提示词（prompt；失败回退中文直拼时是中文）+ 所用风格名。 */
export type GeneratedPicture = { bytes: Buffer; mime: string; prompt: string; style: string };

/** 失败文本：统一前缀、总长截断 200 字符（超长对模型纠正无益）。 */
function failText(message: string): string {
  const text = `生图失败：${message}`;
  return text.length > 200 ? text.slice(0, 200) : text;
}

/**
 * 从模型可见上下文（runtime.reply() 的 records）里收集可作参考图的图：
 * 群友发来的图片/表情包段（record.media）与 bot 自己生成过的图（record.generated，字节为空时跳过）。
 * 按消息时间升序稳定排序（同 time 保持数组原顺序），同一条记录内先 media 再 generated；
 * 收集全部、不截断，编号从 1 递增。
 */
export function collectReferences(records: ChatRecord[]): Reference[] {
  // sort 稳定：time 相同保持传入数组的原顺序。
  const ordered = [...records].sort((a, b) => a.time - b.time);
  const refs: Reference[] = [];
  for (const record of ordered) {
    for (const medium of record.media ?? []) {
      refs.push({ index: refs.length + 1, label: medium.sticker ? "表情包" : "图片", url: medium.url, record });
    }
    const generated = record.generated;
    // 空字节（异常/未完全写入）不能当参考图，跳过。
    if (generated && generated.bytes.length > 0) {
      refs.push({
        index: refs.length + 1,
        label: "你之前生成的图片",
        bytes: generated.bytes,
        mime: generated.mime,
        record,
      });
    }
  }
  return refs;
}

/** 参考图清单段（进回复提示词）；没有参考图时返回 undefined（整段消失）。 */
export function buildReferenceSection(refs: Reference[]): string | undefined {
  if (refs.length === 0) return undefined;
  const lines = ["当前可用上下文里可作参考图的图片（按出现顺序编号；只有这些能用于改图；编号以本清单为准）："];
  for (const ref of refs) {
    if ("url" in ref) {
      lines.push(`#${ref.index} 来自 ${ref.record.name} 的${ref.label}`);
    } else {
      // note 取不到（undefined 或被截断成空串）时退回记录正文（形如 [图片：…]）。
      const note = ref.record.generated?.note || ref.record.text;
      lines.push(`#${ref.index} 来自 ${ref.label}（内容：${note}）`);
    }
  }
  return lines.join("\n");
}

/** imageGenTool 的依赖：出图客户端、风格库、上下文参考图、开始通知与成功回调。 */
export type ImageGenToolDeps = {
  client: {
    reserve(): number;
    /** 该 ticket 前面还有几张（按 reserve 顺序近似；0 = 下一个出图）。 */
    ahead(ticket: number): number;
    release(ticket: number): void;
    generate(
      ticket: number,
      input: { prompt: string; reference?: { bytes: Buffer; mime: string } },
    ): Promise<{ bytes: Buffer; mime: string }>;
  };
  styles: { names(): string[]; list(): StyleInfo[]; read(name: string): string };
  refs: Reference[];
  /** 生图开始时先发的一条通知（带它前面的排队张数）；实现方自己处理失败、不得抛出。
   * 可不传：强制生图轮不需要「开始画图」的通知。 */
  notice?: (ahead: number) => Promise<void>;
  onGenerated: (picture: GeneratedPicture) => void;
  /** 参考图下载；仅 url 变体（群友图片/表情包）使用，缺省走 downloadImage(url, config.images.maxBytes)。 */
  download?: (url: string) => Promise<{ bytes: Buffer; mime: string }>;
};

/**
 * 构造挂给模型的 generate_image 工具：中文画面描述 + 风格名（+ 可选参考图编号）
 * → 导演英文提示词 → 出图。说明文案取 config.gen.prompt（每批重建工具时现读，
 * GEN_PROMPT 热生效）；style 的 enum 取自风格库，reference 的 enum 取自上下文参考图。
 */
export function imageGenTool(deps: ImageGenToolDeps): Tool {
  // 同轮去重标记：chatWithTools 同一轮可能并行发多个调用，先通过校验者胜。
  let claimed = false;
  // 风格清单（名字 + 简介）：每次构造现读，运行期增删改风格文件热生效；坏格式在此抛 StyleError
  // （由 runtime 的构造兜底降级为本次不挂生图）。
  const styles = deps.styles.list();
  // 基础文案固定在最前（枚举与默认风格），其后追加各风格简介供模型挑选。
  // 风格库扫描保证至少一个风格，故简介行必有内容。
  const base = config.gen.defaultStyle
    ? `风格名，取值见本参数的枚举；用户没有明确指定风格时用 ${config.gen.defaultStyle}`
    : "风格名，取值见本参数的枚举";
  const introLines = styles.map((style) => `- ${style.name}：${style.intro.replace(/\s+/g, " ")}`);
  const properties: Record<string, unknown> = {
    prompt: { type: "string", description: "完整的中文画面描述" },
    style: {
      type: "string",
      enum: styles.map((style) => style.name),
      // 默认风格提示每次构造现读 config（GEN_DEFAULT_STYLE 热生效）：让模型知道没指定风格时用哪个。
      // 系统提示词不注入风格清单：风格名只在本参数的 enum 里，文案指向枚举而非提示词。
      description: `${base}\n各风格简介：\n${introLines.join("\n")}`,
    },
  };
  if (deps.refs.length > 0) {
    properties.reference = {
      type: "integer",
      enum: deps.refs.map((ref) => ref.index),
      description: "要基于哪张参考图改图；不传则文生图",
    };
  }
  return {
    definition: {
      type: "function",
      function: {
        name: "generate_image",
        description: config.gen.prompt,
        parameters: { type: "object", properties, required: ["prompt", "style"] },
      },
    },
    handler: async (args) => {
      // 同步段（任何 await 之前）：参数校验失败不占位，紧接着的合法调用仍可执行。
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!prompt) return failText("prompt 不能为空");
      const style = typeof args.style === "string" ? args.style.trim() : "";
      if (!style) return failText("style 不能为空");
      let ref: Reference | undefined;
      if (args.reference !== undefined) {
        // 模型偶尔把编号写成数字字符串（线上实测传过 "1"）：照常接受；其余（"1.5"/"a"/true）仍判无效。
        const raw = args.reference;
        const wanted = typeof raw === "string" ? Number(raw) : raw;
        ref =
          typeof wanted === "number" && Number.isInteger(wanted)
            ? deps.refs.find((item) => item.index === wanted)
            : undefined;
        if (!ref) {
          const valid = deps.refs.map((item) => item.index).join("、");
          return failText(`参考图编号无效（可用：${valid || "无"}）`);
        }
      }
      // 风格必须存在于风格库：names()/read() 可能抛 StyleError（目录被删、重名冲突等）。
      let styleText: string;
      try {
        const names = deps.styles.names();
        if (!names.includes(style)) return failText(`风格不存在：${style}（可用：${names.join("、")}）`);
        styleText = deps.styles.read(style);
      } catch (error) {
        return failText((error as Error).message);
      }
      // 同轮去重：第一处 await 之前置位；已占位直接忽略后续调用。
      if (claimed) return "本轮已有一张图片在生成，忽略本次调用。";
      claimed = true;
      // 全局并发槽位：满了直接失败（文案自带排队数，透出即可）；名额没占上要回滚同轮占位，
      // 免得后续合法调用被「本轮已有一张」误导而实际一张都没画。
      let ticket: number;
      try {
        ticket = deps.client.reserve();
      } catch (error) {
        claimed = false;
        return failText((error as Error).message);
      }
      // 通知由实现方保证不抛（同 opencode onStart 的契约）：带上它前面还有几张（0 = 没在排队）。
      // 未传通知（如强制生图轮）时跳过，不报错。
      if (deps.notice) await deps.notice(deps.client.ahead(ticket));
      // 参考图取值：url 变体要下载（动图不支持，生图端点收不了多帧）；bytes 变体（bot 自己生成的图）
      // 直接用内存字节，不下载、不做 gif 检查。失败释放名额。
      let reference: { bytes: Buffer; mime: string } | undefined;
      if (ref) {
        if ("url" in ref) {
          try {
            const image = await (deps.download?.(ref.url) ?? downloadImage(ref.url, config.images.maxBytes));
            if (image.mime === "image/gif") {
              deps.client.release(ticket);
              return failText("参考图是动图，不支持");
            }
            reference = image;
          } catch (error) {
            deps.client.release(ticket);
            return failText(`参考图下载失败：${(error as Error).message.slice(0, 120)}`);
          }
        } else {
          reference = { bytes: ref.bytes, mime: ref.mime };
        }
      }
      // 导演改写：带参考图且当前 provider 不收图时跳过导演；导演失败也回退中文直拼。
      let finalPrompt: string;
      if (shouldSkipDirector(reference !== undefined)) {
        logger.warn("[gen] 带参考图且当前 LLM 后端不收图，跳过导演，改用中文直拼提示词");
        finalPrompt = buildFallbackPrompt(styleText, prompt);
      } else {
        try {
          finalPrompt = await runDirector({ styleText, userPrompt: prompt, reference });
        } catch (error) {
          logger.warn("[gen] 导演失败，改用中文直拼提示词：", (error as Error).message);
          finalPrompt = buildFallbackPrompt(styleText, prompt);
        }
      }
      // 出图：generate 内部 finally 释放名额；进入前抛错由这里的幂等 release 兜底。
      let image: { bytes: Buffer; mime: string };
      try {
        image = await deps.client.generate(ticket, { prompt: finalPrompt, reference });
      } catch (error) {
        deps.client.release(ticket);
        return failText((error as Error).message.slice(0, 200));
      }
      deps.onGenerated({ bytes: image.bytes, mime: image.mime, prompt: finalPrompt, style });
      return `图片已生成（风格：${style}），会随你下一次 send_reply 的文字一起发出。`;
    },
  };
}
