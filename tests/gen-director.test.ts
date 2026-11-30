/**
 * gen-director.test.ts —— src/gen/director.js 的导演 LLM 测试。
 *
 * 覆盖：
 * - buildDirectorMessages：无图 user 是「风格要求/画面描述」字符串；有图是图片块（data URL）
 *   + 文本块（以「本次生图以上方附图为参考」开头，不含发送者/来源信息）；
 * - cleanDirectorOutput：代码围栏（带/不带语言标记、无换行）、首尾成对引号（含中文引号、
 *   单边保留）、多行压单空格、空输入；
 * - buildFallbackPrompt 两段直拼；
 * - shouldSkipDirector：只有「带参考图且未配 GEN_DIRECTOR_BASE_URL」才跳过；
 * - runDirector：POST /chat/completions（model/max_tokens/stream 正确、无 temperature），
 *   GEN_DIRECTOR_API_KEY 为空时 Authorization 回退 DEEPSEEK_API_KEY；返回清洗后文本；
 * - 非 2xx 抛 DirectorError（含状态码、<200 字符、不含完整响应体）；finish_reason=length
 *   抛「截断」错误。
 *
 * 说明：请求发往本地 http.createServer（不触网）；端口在 listen 后才知道，故先起 server
 * 再设 env，最后动态 import（config.js 在 import 时固化 env）。
 */
import assert from "node:assert/strict";
import http from "node:http";
import { after, test } from "node:test";

// 本地 server：node:test 串行执行，每个测试开头用 serve() 换自己的 handler。
const server = http.createServer();
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;

// 必须在 import director.js（间接 import config.js）之前设置；GEN_DIRECTOR_API_KEY
// 留空验证「回退 DEEPSEEK_API_KEY」。
process.env.GEN_ENABLED = "true";
process.env.GEN_API_BASE_URL = `http://127.0.0.1:${port}`;
process.env.GEN_DIRECTOR_BASE_URL = `http://127.0.0.1:${port}`;
process.env.GEN_DIRECTOR_API_KEY = "";
process.env.GEN_DIRECTOR_MODEL = "director-model";
process.env.DEEPSEEK_API_KEY = "dk";

const { config, DEFAULT_TODAY_GIRL_DIRECTOR_PROMPT } = await import("../src/config.js");
const { buildDirectorMessages, cleanDirectorOutput, buildFallbackPrompt, shouldSkipDirector, runDirector, DirectorError } =
  await import("../src/gen/director.js");

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

type Captured = { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer };

/** 替换共享 server 的 handler：捕获每个请求供断言；respond 写响应并结束。 */
function serve(handler: (item: Captured, respond: (status: number, body: string) => void) => void): Captured[] {
  server.removeAllListeners("request");
  const captured: Captured[] = [];
  server.on("request", (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const item: Captured = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      captured.push(item);
      handler(item, (status, body) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(body);
      });
    });
  });
  return captured;
}

test("buildDirectorMessages 无图：system 原样传入，user 是含风格与画面描述的字符串", () => {
  const messages = buildDirectorMessages({ styleText: "水墨淡彩", userPrompt: "一只猫" }, "你是导演");
  assert.deepEqual(messages, [
    { role: "system", content: "你是导演" },
    { role: "user", content: "风格要求：\n水墨淡彩\n\n画面描述：\n一只猫" },
  ]);
});

test("buildDirectorMessages 有图：图片块在前，text 以参考说明开头且不含发送者信息", () => {
  const bytes = Buffer.from("fake-png-bytes");
  const messages = buildDirectorMessages(
    { styleText: "水墨淡彩", userPrompt: "一只猫", reference: { bytes, mime: "image/png" } },
    "你是导演",
  );
  assert.equal(messages.length, 2);
  assert.equal(messages[0]!.role, "system");
  const user = messages[1]!;
  assert.equal(user.role, "user");
  const content = user.content as unknown;
  assert.ok(Array.isArray(content));
  const blocks = content as Array<{ type: string; image_url?: { url: string }; text?: string }>;
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0]!.type, "image_url");
  const url = blocks[0]!.image_url!.url;
  assert.ok(url.startsWith("data:image/png;base64,"));
  assert.equal(url, `data:image/png;base64,${bytes.toString("base64")}`);
  assert.equal(blocks[1]!.type, "text");
  const text = blocks[1]!.text!;
  assert.ok(text.startsWith("本次生图以上方附图为参考"));
  assert.ok(text.includes("水墨淡彩"));
  assert.ok(text.includes("一只猫"));
  // 导演不认识发送者：text 里不得出现名字/群号类信息。
  assert.ok(!text.includes("张三"));
  assert.ok(!text.includes("12345"));
});

test("cleanDirectorOutput：围栏、成对引号、多行、空串", () => {
  // Markdown 围栏：带语言标记、不带、无换行三种形态。
  assert.equal(cleanDirectorOutput("```json\na cat\n```"), "a cat");
  assert.equal(cleanDirectorOutput("```\na cat\n```"), "a cat");
  assert.equal(cleanDirectorOutput("```a cat```"), "a cat");
  // 首尾成对引号：英文、中文、与围栏叠加。
  assert.equal(cleanDirectorOutput('"a cat"'), "a cat");
  assert.equal(cleanDirectorOutput("'a cat'"), "a cat");
  assert.equal(cleanDirectorOutput("\u201Ca cat\u201D"), "a cat"); // “a cat”
  assert.equal(cleanDirectorOutput("\u2018a cat\u2019"), "a cat"); // ‘a cat’
  assert.equal(cleanDirectorOutput('```\n"a cat"\n```'), "a cat");
  // 单边引号不成对，保留原样。
  assert.equal(cleanDirectorOutput('"a cat'), '"a cat');
  // 多行/多余空白压成单空格。
  assert.equal(cleanDirectorOutput("a cat\n  sitting on\n\nthe moon"), "a cat sitting on the moon");
  // 空输入、纯围栏、纯空白都得空串。
  assert.equal(cleanDirectorOutput(""), "");
  assert.equal(cleanDirectorOutput("``````"), "");
  assert.equal(cleanDirectorOutput("  \n\t "), "");
});

test("buildDirectorMessages 旧路径：不传 tags/negative 时 user 文本逐字节不变，system 用传入值", () => {
  const messages = buildDirectorMessages({ styleText: "水墨淡彩", userPrompt: "一只猫" }, "你是导演");
  assert.equal(messages[0]!.content, "你是导演");
  // 逐字节：与旧模板完全一致的字符串（不因新参数引入任何空白/段落变化）。
  assert.equal((messages[1] as { content: string }).content, `风格要求：\n水墨淡彩\n\n画面描述：\n一只猫`);
  // 传入空串同样走旧路径（falsy 不算非空段）。
  const empty = buildDirectorMessages({ styleText: "水墨淡彩", userPrompt: "一只猫", tags: "", negative: "" }, "你是导演");
  assert.equal((empty[1] as { content: string }).content, `风格要求：\n水墨淡彩\n\n画面描述：\n一只猫`);
});

test("buildDirectorMessages 今日女友路径：四段依次出现，缺段整段消失", () => {
  const full = buildDirectorMessages(
    { styleText: "写实摄影", userPrompt: "一位少女", tags: "1girl, solo", negative: "lowres" },
    "你是导演",
  );
  assert.equal(
    (full[1] as { content: string }).content,
    "风格要求：\n写实摄影\n\n英文标签：\n1girl, solo\n\n中文描述：\n一位少女\n\n需要避免：\nlowres",
  );
  // 只传 tags：没有「需要避免」段。
  const tagsOnly = buildDirectorMessages({ styleText: "写实摄影", userPrompt: "一位少女", tags: "1girl, solo" }, "你是导演");
  const text = (tagsOnly[1] as { content: string }).content;
  assert.equal(text, "风格要求：\n写实摄影\n\n英文标签：\n1girl, solo\n\n中文描述：\n一位少女");
  assert.ok(!text.includes("需要避免"));
  // 只传 negative：中间「英文标签」段消失。
  const negativeOnly = buildDirectorMessages({ styleText: "写实摄影", userPrompt: "一位少女", negative: "lowres" }, "你是导演");
  assert.equal(
    (negativeOnly[1] as { content: string }).content,
    "风格要求：\n写实摄影\n\n中文描述：\n一位少女\n\n需要避免：\nlowres",
  );
});

test("buildDirectorMessages 今日女友路径 + 参考图：仍是图片块 + 文本块，前缀不变", () => {
  const bytes = Buffer.from("fake-png-bytes");
  const messages = buildDirectorMessages(
    { styleText: "写实摄影", userPrompt: "一位少女", tags: "1girl", negative: "lowres", reference: { bytes, mime: "image/png" } },
    "你是导演",
  );
  const blocks = (messages[1] as { content: unknown }).content as Array<{ type: string; text?: string }>;
  assert.equal(blocks.length, 2);
  const text = blocks[1]!.text!;
  assert.ok(text.startsWith("本次生图以上方附图为参考。\n\n"));
  assert.ok(text.includes("英文标签：\n1girl"));
  assert.ok(text.endsWith("需要避免：\nlowres"));
});

test("buildFallbackPrompt：两参逐字节不变，四参按段拼", () => {
  assert.equal(buildFallbackPrompt("水墨淡彩", "一只猫"), "风格要求：\n水墨淡彩\n\n画面内容：\n一只猫");
  assert.equal(
    buildFallbackPrompt("写实摄影", "一位少女", "1girl, solo", "lowres"),
    "风格要求：\n写实摄影\n\n英文标签：\n1girl, solo\n\n画面内容：\n一位少女\n\n需要避免：\nlowres",
  );
  assert.equal(
    buildFallbackPrompt("写实摄影", "一位少女", "1girl, solo"),
    "风格要求：\n写实摄影\n\n英文标签：\n1girl, solo\n\n画面内容：\n一位少女",
  );
  // 空串与缺省等价，走旧两段。
  assert.equal(buildFallbackPrompt("写实摄影", "一位少女", "", ""), "风格要求：\n写实摄影\n\n画面内容：\n一位少女");
});

test("runDirector：传 tags 时 system 是今日女友默认提示词，不传时是 GEN_DIRECTOR_PROMPT", async () => {
  let captured = serve((_item, respond) =>
    respond(200, JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] })),
  );
  await runDirector({ styleText: "写实摄影", userPrompt: "一位少女", tags: "1girl", negative: "lowres" });
  const tagged = JSON.parse(captured[0]!.body.toString("utf8"));
  assert.equal(tagged.messages[0].content, DEFAULT_TODAY_GIRL_DIRECTOR_PROMPT);
  assert.ok(tagged.messages[0].content.includes("需要避免"));

  captured = serve((_item, respond) =>
    respond(200, JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] })),
  );
  await runDirector({ styleText: "水墨淡彩", userPrompt: "一只猫" });
  const legacy = JSON.parse(captured[0]!.body.toString("utf8"));
  assert.equal(legacy.messages[0].content, config.gen.director.prompt);
});

test("shouldSkipDirector：仅「带参考图且未配 GEN_DIRECTOR_BASE_URL」时跳过", () => {
  // env 已把 GEN_DIRECTOR_BASE_URL 指向本地 server。
  assert.equal(shouldSkipDirector(true), false);
  assert.equal(shouldSkipDirector(false), false);
  const prev = config.gen.director.baseUrl;
  config.gen.director.baseUrl = "";
  try {
    assert.equal(shouldSkipDirector(true), true);
    assert.equal(shouldSkipDirector(false), false);
  } finally {
    config.gen.director.baseUrl = prev;
  }
});

test("runDirector 成功：POST /chat/completions、model/max_tokens 正确、Bearer 正确、返回清洗后文本", async () => {
  const captured = serve((_item, respond) =>
    respond(200, JSON.stringify({ choices: [{ message: { content: '  "a cat in ink wash style"  ' }, finish_reason: "stop" }] })),
  );
  const prompt = await runDirector({ styleText: "水墨淡彩", userPrompt: "一只猫" });
  // 引号与首尾空白被清洗掉。
  assert.equal(prompt, "a cat in ink wash style");
  assert.equal(captured.length, 1);
  const req = captured[0]!;
  assert.equal(req.method, "POST");
  assert.equal(req.url, "/chat/completions");
  // GEN_DIRECTOR_API_KEY 留空 → 回退 DEEPSEEK_API_KEY=dk。
  assert.equal(req.headers.authorization, "Bearer dk");
  const body = JSON.parse(req.body.toString("utf8"));
  assert.equal(body.model, "director-model");
  assert.equal(body.max_tokens, 1024);
  assert.equal(body.stream, false);
  assert.equal("temperature" in body, false);
  // system 是 GEN_DIRECTOR_PROMPT 默认文案；user 是无图纯文本形态。
  assert.equal(body.messages[0].role, "system");
  assert.equal(body.messages[0].content, config.gen.director.prompt);
  assert.equal(body.messages[1].role, "user");
  assert.equal(body.messages[1].content, "风格要求：\n水墨淡彩\n\n画面描述：\n一只猫");
});

test("runDirector 非 2xx：抛 DirectorError，含状态码且 <200 字符", async () => {
  const noise = "x".repeat(500);
  serve((_item, respond) => respond(503, JSON.stringify({ error: { message: noise } })));
  await assert.rejects(
    runDirector({ styleText: "s", userPrompt: "p" }),
    (error: unknown) => {
      assert.ok(error instanceof DirectorError);
      const message = (error as Error).message;
      assert.match(message, /503/);
      assert.ok(message.length < 200);
      assert.ok(!message.includes(noise));
      return true;
    },
  );
});

test("runDirector finish_reason=length：抛「截断」DirectorError", async () => {
  serve((_item, respond) =>
    respond(200, JSON.stringify({ choices: [{ message: { content: "half of a prompt" }, finish_reason: "length" }] })),
  );
  await assert.rejects(
    runDirector({ styleText: "s", userPrompt: "p" }),
    (error: unknown) => error instanceof DirectorError && /截断/.test((error as Error).message),
  );
});

test("runDirector 在 GEN_DIRECTOR_API_KEY 为空时回退 DEEPSEEK_API_KEY", async () => {
  const captured = serve((_item, respond) =>
    respond(200, JSON.stringify({ choices: [{ message: { content: "ok prompt" }, finish_reason: "stop" }] })),
  );
  const prompt = await runDirector({ styleText: "s", userPrompt: "p" });
  assert.equal(prompt, "ok prompt");
  assert.equal(captured[0]!.headers.authorization, "Bearer dk");
});
