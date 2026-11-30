/**
 * gen-reference.test.ts —— 生图参考图收集、清单文案与 generate_image 工具（src/chat/image-gen.ts）。
 *
 * 覆盖：
 * - collectReferences：按消息时间升序编号（同 time 保持数组原顺序）、表情包标签、
 *   无 media 的记录跳过、收集全部不设上限、上下文里更早批次（上一批）的图也收集；
 *   bot 自己生成的图（record.generated）与 media 一并收集、同记录内编号连续，
 *   bytes 为空的 generated 跳过；
 * - buildReferenceSection：空清单返回 undefined；非空给出「#n 来自 某人 的图片/表情包」清单；
 *   bytes 变体（生成图）输出「来自 你之前生成的图片（内容：…）」，url/bytes 混排编号连续；
 * - imageGenTool：参数非法不占位、同轮去重、队列满文案透出与占位回滚、
 *   参考图动图拒绝并释放名额、
 *   bytes 变体参考图不下载（download 桩抛错也不影响）、generate 收到 {bytes, mime}、
 *   导演失败回退中文直拼仍出图、成功经 onGenerated 回报且用导演输出、
 *   无参考图时 generate 收到 reference: undefined、
 *   reference 传数字字符串（线上实测 "1"）照常命中、
 *   style.description 在配了 GEN_DEFAULT_STYLE 时点名默认风格并列出各风格简介（热生效）、
 *   notice 收到 ahead（本张前面的排队张数）。
 *
 * 导演路径经 globalThis.fetch 桩驱动（默认 provider 是 deepseek、不收图：带参考图的用例
 * 直接跳过导演，无参考图的用例把 fetch 桩掉），用例结束前还原；
 * 测试模式下 config.ts 不读本地 .env，只有这里显式设置的 env 生效。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { GeneratedPicture, ImageGenToolDeps, Reference } from "../src/chat/image-gen.js";
import type { ChatRecord } from "../src/chat/history.js";

// 导演走 provider 层构造客户端，需要一个密钥（测试不触网）。
process.env.DEEPSEEK_API_KEY = "test-key";
// 默认风格：让 config 构建出 defaultStyle=cinematic，供工具定义的 style.description 用例断言。
process.env.GEN_DEFAULT_STYLE = "cinematic";

// 动态 import：让上面的 env 先于 config.ts 读取（静态 import 会被提升到赋值之前）。
const { collectReferences, buildReferenceSection, imageGenTool } = await import("../src/chat/image-gen.js");
const { QueueFullError } = await import("../src/gen/client.js");
const { config } = await import("../src/config.js");

/** 构造一条最小 ChatRecord（collectReferences 只关心 time/name/media）。 */
function record(time: number, name: string, media?: Array<{ url: string; sticker: boolean }>): ChatRecord {
  return { userId: 1, name, text: "", time, fromBot: false, atBot: false, replyToBot: false, mentionsBot: false, media };
}

/** 构造一条 Reference（工具用例只需要 index/label/url；record 仅用于展示名）。 */
function ref(index: number, label: "图片" | "表情包", url: string, name = "张三"): Reference {
  return { index, label, url, record: record(0, name) };
}

/**
 * fake 依赖工厂：记录 release/notice/download/generate/onGenerated 的调用；行为按 options 可控。
 * reserve 固定返回 7，便于断言 release 的是哪个名额；ahead 默认 0（没在排队）。
 */
function makeDeps(options: {
  refs?: Reference[];
  styleText?: string;
  reserveError?: Error;
  /** 依次抛出的 reserve 错误：抛完即恢复成功（返回 7），供「失败后重试」用例使用。 */
  reserveErrors?: Error[];
  download?: { bytes: Buffer; mime: string } | Error;
  generate?: { bytes: Buffer; mime: string } | Error;
  /** ahead(7) 的返回值（本张前面还有几张在画）；缺省 0。 */
  ahead?: number;
} = {}) {
  const names = ["watercolor", "pixel"];
  const log = {
    released: [] as number[],
    notices: [] as number[],
    downloads: [] as string[],
    generated: [] as GeneratedPicture[],
    inputs: [] as Array<{ prompt: string; reference?: { bytes: Buffer; mime: string } }>,
  };
  const deps: ImageGenToolDeps = {
    client: {
      reserve: () => {
        const queued = options.reserveErrors?.shift();
        if (queued) throw queued;
        if (options.reserveError) throw options.reserveError;
        return 7;
      },
      ahead: () => options.ahead ?? 0,
      release: (ticket) => log.released.push(ticket),
      generate: async (_ticket, input) => {
        log.inputs.push(input);
        if (options.generate instanceof Error) throw options.generate;
        return options.generate ?? { bytes: Buffer.from("img"), mime: "image/png" };
      },
    },
    styles: {
      names: () => names,
      list: () => [
        { name: "watercolor", intro: "水彩，柔和笔触" },
        { name: "pixel", intro: "像素画，有限调色板" },
      ],
      read: (name) => {
        if (!names.includes(name)) throw new Error(`未知风格名：${name}`);
        return options.styleText ?? `${name} 风格说明`;
      },
    },
    refs: options.refs ?? [],
    notice: async (ahead) => {
      log.notices.push(ahead);
    },
    onGenerated: (picture) => log.generated.push(picture),
    download:
      options.download === undefined
        ? undefined
        : async (url) => {
            log.downloads.push(url);
            if (options.download instanceof Error) throw options.download;
            return options.download;
          },
  };
  return { deps, log };
}

/** 把 globalThis.fetch 换成固定响应，跑完还原；响应形状只需覆盖 runDirector 用到的字段。 */
async function withDirectorFetch(response: () => unknown, run: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => response()) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = original;
  }
}

/** 导演 2xx 响应（content 即导演输出）；每次新建 Response，SDK 要读 content-type。 */
const okDirector = (content: string) => () =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

/** 导演 5xx 响应：runDirector 转 DirectorError，触发回退。 */
const failDirector = () => new Response("服务端炸了", { status: 500 });

// 按时间升序编号；同 time 保持数组原顺序；无 media 的记录跳过；表情包标签生效。
test("collectReferences orders by time, skips media-less records and labels stickers", () => {
  const a = record(300, "张三", [{ url: "http://a/1", sticker: false }]);
  const b = record(100, "李四", [{ url: "http://b/1", sticker: true }, { url: "http://b/2", sticker: false }]);
  const c = record(200, "王五"); // 无 media：跳过
  const d = record(200, "赵六", [{ url: "http://d/1", sticker: true }]);
  const refs = collectReferences([a, b, c, d]);
  // time 升序：b(100) → c(200，无图) → d(200，与 c 同 time 保持数组原顺序) → a(300)。
  assert.deepEqual(
    refs.map((item) => [item.index, item.label, item.url, item.record.name]),
    [
      [1, "表情包", "http://b/1", "李四"],
      [2, "图片", "http://b/2", "李四"],
      [3, "表情包", "http://d/1", "赵六"],
      [4, "图片", "http://a/1", "张三"],
    ],
  );
});

// 收集上下文内全部图片，不设张数上限：12 段全收、编号连续 1-12。
test("collectReferences gathers every image in the context without capping", () => {
  const records: ChatRecord[] = [];
  for (let i = 0; i < 6; i++) {
    records.push(
      record(1000 + i, `张三${i}`, [{ url: `http://x/${i}`, sticker: false }, { url: `http://y/${i}`, sticker: true }]),
    );
  }
  const refs = collectReferences(records);
  assert.equal(refs.length, 12);
  assert.deepEqual(
    refs.map((item) => item.index),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
  );
  assert.equal(refs[11]!.url, "http://y/5");
});

// 上一批的图也在上下文里：时间更早的记录（如 gate skip 未回应的那批）照常收集、编号按时间升序；
// 清单首行声明「当前可用上下文」而非「本批消息」。
test("collectReferences includes older records beyond the current batch", () => {
  const earlier = record(100, "张三", [{ url: "http://old/1", sticker: false }]); // 上一批：时间更早
  const current = record(900, "李四", [{ url: "http://new/1", sticker: true }]);
  const refs = collectReferences([current, earlier]); // 传入顺序与时间顺序相反
  assert.deepEqual(
    refs.map((item) => [item.index, item.url]),
    [
      [1, "http://old/1"], // 时间更早的排前
      [2, "http://new/1"],
    ],
  );
  assert.match(buildReferenceSection(refs)!, /当前可用上下文里可作参考图的图片/);
});

// 清单段：空返回 undefined；非空给出编号来源与「只有这些能用于改图」的护栏句。
test("buildReferenceSection renders numbered sources and is undefined when empty", () => {
  assert.equal(buildReferenceSection([]), undefined);
  const text = buildReferenceSection([ref(1, "图片", "http://a", "张三"), ref(2, "表情包", "http://b", "李四")]);
  assert.match(text!, /只有这些能用于改图/);
  assert.match(text!, /#1 来自 张三 的图片/);
  assert.match(text!, /#2 来自 李四 的表情包/);
});

// 参考图编号非法（未命中/非整数）返回失败文本且不占位：紧接着的合法调用照常走完。
// 合法调用带参考图 → 当前 provider（默认 deepseek）不收图，直接跳过导演，无需 fetch。
test("invalid reference number fails without claiming the slot", async () => {
  const { deps, log } = makeDeps({
    refs: [ref(1, "图片", "http://r/1")],
    download: { bytes: Buffer.from("png"), mime: "image/png" },
  });
  const tool = imageGenTool(deps);
  const bad = await tool.handler({ prompt: "画个猫", style: "watercolor", reference: 99 });
  assert.match(bad, /^生图失败：参考图编号无效/);
  assert.match(bad, /可用：1/);
  // 数字字符串 "1" 现在能命中（见下个用例），这里用非整数字符串验证仍判无效。
  const notInteger = await tool.handler({ prompt: "画个猫", style: "watercolor", reference: "1.5" });
  assert.match(notInteger, /^生图失败：参考图编号无效/);
  // 前两次都没占位：第三次合法调用正常出图。
  const ok = await tool.handler({ prompt: "画个猫", style: "watercolor", reference: 1 });
  assert.match(ok, /^图片已生成/);
  assert.equal(log.inputs.length, 1);
});

// reference 传数字字符串（线上实测模型传过 "1"）：照常命中、走完下载并经 onGenerated 回报；
// "1.5" 这类非整数字符串仍返回「参考图编号无效」。
test("a string reference number is accepted and reaches onGenerated", async () => {
  const { deps, log } = makeDeps({
    refs: [ref(1, "图片", "http://r/1")],
    download: { bytes: Buffer.from("png"), mime: "image/png" },
  });
  const tool = imageGenTool(deps);
  const bad = await tool.handler({ prompt: "画个猫", style: "watercolor", reference: "1.5" });
  assert.match(bad, /^生图失败：参考图编号无效/);
  const ok = await tool.handler({ prompt: "画个猫", style: "watercolor", reference: "1" });
  assert.match(ok, /^图片已生成/);
  assert.equal(log.generated.length, 1);
  assert.equal(log.downloads.length, 1);
  // "1" 命中 #1：下载的正是该参考图。
  assert.equal(log.downloads[0], "http://r/1");
});

// 同一工具实例只画一张：第一张开始后，后续调用直接被忽略。
test("only one image per tool instance; later calls are ignored", async () => {
  const { deps, log } = makeDeps({
    refs: [ref(1, "图片", "http://r/1")],
    download: { bytes: Buffer.from("png"), mime: "image/png" },
  });
  const tool = imageGenTool(deps);
  const first = await tool.handler({ prompt: "画个猫", style: "watercolor", reference: 1 });
  assert.match(first, /^图片已生成/);
  const second = await tool.handler({ prompt: "再画一张", style: "watercolor", reference: 1 });
  assert.equal(second, "本轮已有一张图片在生成，忽略本次调用。");
  assert.equal(log.inputs.length, 1);
});

// 队列满：QueueFullError 的文案（含排队数）原样透出为失败文本。
test("queue-full message passes through as a failure text", async () => {
  const { deps } = makeDeps({ reserveError: new QueueFullError(2) });
  const tool = imageGenTool(deps);
  const out = await tool.handler({ prompt: "画个猫", style: "watercolor" });
  assert.match(out, /^生图失败：生图队列已满（前面还有 2 张在画）/);
});

// 队列满后回滚占位：reserve 第一次抛 QueueFullError、第二次成功，第二次调用不会被
// 「本轮已有一张」误导，能走到 onGenerated。（带参考图：导演端点留空直接跳过，无需 fetch 桩。）
test("queue full rolls back the claim so a retry can generate", async () => {
  const { deps, log } = makeDeps({
    refs: [ref(1, "图片", "http://r/1")],
    download: { bytes: Buffer.from("png"), mime: "image/png" },
    reserveErrors: [new QueueFullError(3)],
  });
  const tool = imageGenTool(deps);
  const full = await tool.handler({ prompt: "画个猫", style: "watercolor", reference: 1 });
  assert.match(full, /^生图失败：生图队列已满（前面还有 3 张在画）/);
  const ok = await tool.handler({ prompt: "画个猫", style: "watercolor", reference: 1 });
  assert.match(ok, /^图片已生成/);
  assert.equal(log.generated.length, 1);
});

// 参考图是动图：直接拒绝，释放名额，不进入生图。
test("a gif reference is rejected and the queue ticket is released", async () => {
  const { deps, log } = makeDeps({
    refs: [ref(1, "图片", "http://r/gif")],
    download: { bytes: Buffer.from("GIF"), mime: "image/gif" },
    generate: { bytes: Buffer.from("img"), mime: "image/png" },
  });
  const tool = imageGenTool(deps);
  const out = await tool.handler({ prompt: "改成蓝色", style: "watercolor", reference: 1 });
  assert.match(out, /^生图失败：参考图是动图，不支持/);
  assert.deepEqual(log.released, [7]);
  assert.equal(log.inputs.length, 0);
  assert.equal(log.generated.length, 0);
  assert.deepEqual(log.notices, [0]);
});

// 导演失败（fetch 桩返回 5xx）：回退到中文直拼提示词，仍然出图。
test("director failure falls back to the Chinese literal prompt and still generates", async () => {
  const { deps, log } = makeDeps({ styleText: "水彩：柔和笔触" });
  const tool = imageGenTool(deps);
  await withDirectorFetch(failDirector, async () => {
    const out = await tool.handler({ prompt: "一只猫", style: "watercolor" });
    assert.match(out, /^图片已生成/);
  });
  assert.equal(log.inputs[0]!.prompt, "风格要求：\n水彩：柔和笔触\n\n画面内容：\n一只猫");
  assert.equal(log.generated.length, 1);
});

// 成功路径：导演输出（英文提示词）传给 generate，并经 onGenerated 回报（带风格名）。
test("successful run reports the director prompt via onGenerated", async () => {
  const { deps, log } = makeDeps({ styleText: "水彩：柔和笔触" });
  const tool = imageGenTool(deps);
  await withDirectorFetch(okDirector("a watercolor cat, soft light"), async () => {
    const out = await tool.handler({ prompt: "一只猫", style: "watercolor" });
    assert.match(out, /^图片已生成（风格：watercolor）/);
  });
  assert.equal(log.generated.length, 1);
  assert.equal(log.generated[0]!.prompt, "a watercolor cat, soft light");
  assert.equal(log.generated[0]!.style, "watercolor");
  assert.equal(log.inputs[0]!.prompt, "a watercolor cat, soft light");
});

// 无参考图的文生图：generate 收到 reference: undefined，也不发起任何下载。
test("text-to-image passes reference: undefined and never downloads", async () => {
  const { deps, log } = makeDeps({
    refs: [ref(1, "图片", "http://r/1")],
    download: { bytes: Buffer.from("png"), mime: "image/png" },
  });
  const tool = imageGenTool(deps);
  await withDirectorFetch(okDirector("english"), async () => {
    await tool.handler({ prompt: "一只猫", style: "watercolor" });
  });
  assert.equal(log.inputs[0]!.reference, undefined);
  assert.equal(log.downloads.length, 0);
});

// style 参数的 description 提示默认风格：配了 GEN_DEFAULT_STYLE（本文件顶部 env）就点名；
// 工具每批重建时现读 config，置空（同 /重载 热生效）后下次构造即不再出现该句。
test("style description names the default style when configured", () => {
  const styleDescription = (tool: ReturnType<typeof imageGenTool>) => {
    const parameters = tool.definition.function.parameters as { properties: { style: { description: string } } };
    return parameters.properties.style.description;
  };
  const withDefault = styleDescription(imageGenTool(makeDeps().deps));
  assert.match(withDefault, /风格名，取值见本参数的枚举/);
  assert.match(withDefault, /用户没有明确指定风格时用 cinematic/);
  // 置空后重新构造（热生效路径）：基础文案保留、默认句消失。
  config.gen.defaultStyle = "";
  const bare = styleDescription(imageGenTool(makeDeps().deps));
  assert.match(bare, /风格名，取值见本参数的枚举/);
  assert.doesNotMatch(bare, /用户没有明确指定风格/);
  // 恢复构建值，不给后续用例留下隐式状态。
  config.gen.defaultStyle = "cinematic";
});

// style 参数的 description 追加各风格简介（取自 styles.list()，供模型挑选）：
// 基础文案仍在最前，每个风格一行「- 名：简介」。
test("style description lists each style intro", () => {
  const tool = imageGenTool(makeDeps().deps);
  const parameters = tool.definition.function.parameters as {
    properties: { style: { description: string; enum: string[] } };
  };
  const description = parameters.properties.style.description;
  assert.match(description, /^风格名，取值见本参数的枚举/);
  assert.match(description, /各风格简介：/);
  assert.match(description, /- watercolor：水彩，柔和笔触/);
  assert.match(description, /- pixel：像素画，有限调色板/);
  assert.deepEqual(parameters.properties.style.enum, ["watercolor", "pixel"]);
});

// notice 收到本张前面的排队张数：ahead=2 时 notice 收到 2（runtime 据此拼「第 3 位」）。
test("notice receives the ahead count", async () => {
  const { deps, log } = makeDeps({ ahead: 2 });
  const tool = imageGenTool(deps);
  await withDirectorFetch(okDirector("english"), async () => {
    const out = await tool.handler({ prompt: "一只猫", style: "watercolor" });
    assert.match(out, /^图片已生成/);
  });
  assert.deepEqual(log.notices, [2]);
});

/** 构造一张 bot 自己生成的图（bytes 默认非空）。 */
function generated(overrides: { bytes?: Buffer; mime?: string; note?: string; prompt?: string; style?: string } = {}) {
  return {
    bytes: overrides.bytes ?? Buffer.from("gen-png"),
    mime: overrides.mime ?? "image/png",
    note: overrides.note ?? "一只蓝猫",
    prompt: overrides.prompt ?? "a blue cat",
    style: overrides.style ?? "watercolor",
  };
}

/** 构造一条带 generated 的记录（可选 media 混排）。 */
function recordWithGenerated(
  time: number,
  name: string,
  gen: ReturnType<typeof generated>,
  media?: Array<{ url: string; sticker: boolean }>,
): ChatRecord {
  return { ...record(time, name, media), fromBot: true, generated: gen };
}

// bot 自己生成的图与 media 一并收集：同一条记录内 media 在前、generated 在后，编号连续；
// bytes 为空的 generated 跳过（异常/未完成写入不能当参考图）。
test("collectReferences includes generated images and skips empty bytes", () => {
  const a = recordWithGenerated(100, "bot", generated({ note: "蓝猫" }), [{ url: "http://a/1", sticker: false }]);
  const b = recordWithGenerated(200, "bot", generated({ bytes: Buffer.alloc(0), note: "空的" }));
  const refs = collectReferences([b, a]);
  assert.deepEqual(
    refs.map((item) => [item.index, item.label, "url" in item ? item.url : "bytes"]),
    [
      [1, "图片", "http://a/1"],
      [2, "你之前生成的图片", "bytes"],
    ],
  );
  // generated 变体携带记录的 bytes/mime。
  const bytesRef = refs[1]!;
  assert.ok(!("url" in bytesRef));
  assert.deepEqual(bytesRef.bytes, a.generated!.bytes);
  assert.equal(bytesRef.mime, "image/png");
});

// 清单：bytes 变体输出「来自 你之前生成的图片（内容：…）」，note 缺失时退回记录正文；
// url/bytes 混排编号连续、首行声明编号以本清单为准。
test("buildReferenceSection renders generated images beside url references", () => {
  const plain = record(100, "张三", [{ url: "http://a/1", sticker: false }]);
  const genNote = recordWithGenerated(200, "bot", generated({ note: "蓝猫在窗台" }));
  const genNoNote = recordWithGenerated(300, "bot", generated({ note: "" }));
  genNoNote.text = "[图片：一只狗]";
  const refs = collectReferences([plain, genNote, genNoNote]);
  const text = buildReferenceSection(refs)!;
  assert.match(text, /#1 来自 张三 的图片/);
  assert.match(text, /#2 来自 你之前生成的图片（内容：蓝猫在窗台）/);
  // note 为空字符串时退回 record.text。
  assert.match(text, /#3 来自 你之前生成的图片（内容：\[图片：一只狗\]）/);
  assert.match(text, /编号以本清单为准/);
});

// 选中 bytes 变体：不调用 deps.download（桩直接抛错证明没走下载），
// generate 收到的 reference 就是记录里的 {bytes, mime}。
test("a generated reference is used directly without downloading", async () => {
  const genBytes = Buffer.from("generated-bytes");
  const genRecord = recordWithGenerated(100, "bot", generated({ bytes: genBytes, mime: "image/webp" }));
  const refs = collectReferences([genRecord]);
  const { deps, log } = makeDeps({
    refs,
    // 会抛错的下载桩：bytes 变体若走下载就会失败。
    download: new Error("不该下载"),
  });
  const tool = imageGenTool(deps);
  // 当前 provider（默认 deepseek）不收图：带参考图直接跳过导演，无需 fetch 桩。
  const out = await tool.handler({ prompt: "改成夜景", style: "watercolor", reference: 1 });
  assert.match(out, /^图片已生成/);
  assert.equal(log.downloads.length, 0);
  assert.deepEqual(log.inputs[0]!.reference, { bytes: genBytes, mime: "image/webp" });
  assert.equal(log.generated.length, 1);
});
