/**
 * gen-client.test.ts —— src/gen/client.js 的生图请求测试。
 *
 * 覆盖：
 * - 无参考图：POST /images/generations，JSON 含 prompt/n:1/size/output_format/output_compression，
 *   不含 response_format；GEN_MODEL 非空时带 model、留空不带；GEN_API_KEY 为空时
 *   不发 Authorization、非空时 Bearer 正确；
 * - 有参考图：POST /images/edits multipart，字段 image（filename/type）、prompt、n、
 *   size、output_format，绝无 image[]/mask/response_format；
 * - 命中 dispatcher：PROXY_URL 配坏代理（127.0.0.1:1）+ 本机端点，请求直连绕过坏
 *   代理、改走 undici 8 的 fetch；edits 的 multipart 必须用同源 UndiciFormData 构建，
 *   绝不退化成 text/plain + "[object FormData]"；
 * - reserve/release：queueMax 满时抛 QueueFullError（带排队数），release 归还名额且幂等；
 * - FIFO 串行（concurrency=1）：两个 generate 并发发起，第二个请求必须等第一个响应结束才到达 server；
 * - 并发槽位（concurrency=2）：两个请求必须都到达 server 后才各自响应；热扩容只在下次 releaseSlot 生效、不偷跑；
 * - b64_json 解码与 MIME 推断（output_format 优先，未知格式按魔数兜底）；
 *   超过 GEN_MAX_BYTES 抛 ImageGenError；
 * - 非 2xx：错误文案含状态码、长度 <200 字符、不含完整响应体；
 * - output_compression：默认 85 恒发送、配了按数字规整（不再有「留空不发送」的路径）。
 *
 * 说明：请求发往本地 http.createServer（不触网）；GEN_API_BASE_URL 在 server 监听后
 * 才知道端口，故动态写进 config.gen（其余配置在动态 import 前用 env 设置）。
 */
import assert from "node:assert/strict";
import http from "node:http";
import { after, test } from "node:test";

// 必须在 import gen/client.js（间接 import config.js）之前设置。
process.env.GEN_ENABLED = "true";
process.env.GEN_API_KEY = "gen-test-key";
process.env.GEN_MODEL = "gen-test-model";
process.env.GEN_SIZE = "512x512";
process.env.GEN_OUTPUT_FORMAT = "png";
// 上限压小（64 字节）：正常出图 16 字节能过、超限测试 65 字节被拒。
process.env.GEN_MAX_BYTES = "64";
process.env.GEN_QUEUE_MAX = "2";
process.env.GEN_CONCURRENCY = "1";
process.env.GEN_TIMEOUT_MS = "5000";
// 坏代理：本文件所有请求都指向 127.0.0.1（私网），dispatcherFor 全部命中直连分支、
// 改走 undici 8 的 fetch——文件因此整体覆盖「命中 dispatcher」路径（JSON 请求顺带被
// 验证不受影响）；坏代理若被误用，任何用例都会连不上而失败。
process.env.PROXY_URL = "http://127.0.0.1:1";
// GEN_API_BASE_URL 留空：由测试动态写入。GEN_OUTPUT_COMPRESSION 不设，验证默认值 85。

const { config } = await import("../src/config.js");
const { ImageGenClient, ImageGenError, QueueFullError, buildEditForm, buildGenerationBody } = await import(
  "../src/gen/client.js"
);

// 真实 PNG 签名 + 填充：够 sniffMime 识别，且远小于 GEN_MAX_BYTES=64。
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
const PNG_B64 = PNG_BYTES.toString("base64");
const okBody = JSON.stringify({ data: [{ b64_json: PNG_B64 }] });

// 本地 server：node:test 串行执行，每个测试开头用 serve() 换自己的 handler。
const server = http.createServer();
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;
config.gen.apiBaseUrl = `http://127.0.0.1:${port}`;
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 轮询等待条件成立（超时抛错，防止测试挂死）。 */
async function waitUntil(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("waitUntil 超时");
    await delay(10);
  }
}

test("generations 走 JSON：字段齐全、无 response_format、Bearer 正确", async () => {
  const captured = serve((_item, respond) => respond(200, okBody));
  const client = new ImageGenClient();
  const image = await client.generate(client.reserve(), { prompt: "一只在月下打盹的猫" });

  assert.equal(captured.length, 1);
  const req = captured[0]!;
  assert.equal(req.method, "POST");
  assert.equal(req.url, "/images/generations");
  assert.equal(req.headers.authorization, "Bearer gen-test-key");
  const body = JSON.parse(req.body.toString("utf8"));
  assert.equal(body.prompt, "一只在月下打盹的猫");
  assert.equal(body.n, 1);
  assert.equal(body.size, "512x512");
  assert.equal(body.output_format, "png");
  assert.equal(body.model, "gen-test-model");
  assert.equal("response_format" in body, false);
  // b64 解码回原字节；MIME 按 output_format 推断。
  assert.deepEqual(image.bytes, PNG_BYTES);
  assert.equal(image.mime, "image/png");
});

test("GEN_API_KEY 为空时不发 Authorization；GEN_MODEL 为空时不带 model", async () => {
  const prevKey = config.gen.apiKey;
  const prevModel = config.gen.model;
  config.gen.apiKey = "";
  config.gen.model = "";
  try {
    const captured = serve((_item, respond) => respond(200, okBody));
    const client = new ImageGenClient();
    await client.generate(client.reserve(), { prompt: "x" });
    const req = captured[0]!;
    assert.equal(req.headers.authorization, undefined);
    const body = JSON.parse(req.body.toString("utf8"));
    assert.equal("model" in body, false);
  } finally {
    config.gen.apiKey = prevKey;
    config.gen.model = prevModel;
  }
});

test("edits 走 multipart：字段齐全、image 带文件名与类型、绝无 image[]", async () => {
  const captured = serve((_item, respond) => respond(200, okBody));
  const client = new ImageGenClient();
  await client.generate(client.reserve(), {
    prompt: "照着这张画",
    reference: { bytes: Buffer.from("fake-jpeg-bytes"), mime: "image/jpeg" },
  });

  assert.equal(captured.length, 1);
  const req = captured[0]!;
  assert.equal(req.url, "/images/edits");
  assert.match(String(req.headers["content-type"]), /^multipart\/form-data; boundary=/);
  // multipart 按字节读（latin1 保留原始字节），逐字段断言。
  const text = req.body.toString("latin1");
  assert.match(text, /name="image"; filename="reference\.jpg"/);
  assert.match(text, /Content-Type: image\/jpeg/);
  assert.match(text, /name="prompt"/);
  assert.match(text, /name="n"/);
  assert.match(text, /name="size"/);
  assert.match(text, /name="output_format"/);
  assert.match(text, /name="model"/);
  // 绝不出现的字段。
  assert.doesNotMatch(text, /image\[\]/);
  assert.doesNotMatch(text, /name="mask"/);
  assert.doesNotMatch(text, /response_format/);
});

test("命中 dispatcher（坏代理 + 本机端点）时 edits 必须发 multipart", async () => {
  // PROXY_URL 是坏代理（127.0.0.1:1）而请求仍能到达：私网端点命中直连 dispatcher、改走
  // undici 8 的 fetch；其 webidl.is.FormData 按私有字段判定、不识别全局 FormData 实例，
  // multipart 必须用同源 UndiciFormData 构建——否则 body 退化成 text/plain + "[object FormData]"。
  const captured = serve((_item, respond) => respond(200, okBody));
  const client = new ImageGenClient();
  await client.generate(client.reserve(), {
    prompt: "照着这张画",
    reference: { bytes: Buffer.from("fake-png-bytes"), mime: "image/png" },
  });

  assert.equal(captured.length, 1);
  const req = captured[0]!;
  assert.equal(req.url, "/images/edits");
  assert.match(String(req.headers["content-type"]), /^multipart\/form-data; boundary=/);
  const text = req.body.toString("latin1");
  assert.match(text, /name="image"; filename="reference\.png"/);
  assert.ok(!text.includes("[object FormData]"), "body 不应是字符串化的全局 FormData");
});

test("reserve 满时抛 QueueFullError，release 归还名额且幂等", () => {
  const client = new ImageGenClient();
  const t1 = client.reserve();
  const t2 = client.reserve();
  assert.equal(client.queued, 2);
  assert.throws(
    () => client.reserve(),
    (error: unknown) => error instanceof QueueFullError && error.queued === 2,
  );
  // 重复 release 同一 ticket 无副作用，release 后能再 reserve。
  client.release(t1);
  client.release(t1);
  const t3 = client.reserve();
  assert.ok(t3 > t2);
  assert.equal(client.queued, 2);
  client.release(t2);
  client.release(t3);
  assert.equal(client.queued, 0);
});

// ahead 反映 FIFO 里它前面还有几张：先占的排前（ahead=0），后占的排在后面（ahead=1），
// 前面的完成/释放后它就成为下一个。本文件 GEN_QUEUE_MAX=2，最多同时占两个名额。
test("ahead counts reserved tickets with smaller numbers", () => {
  const client = new ImageGenClient();
  const a = client.reserve();
  assert.equal(client.ahead(a), 0);
  const b = client.reserve();
  assert.equal(client.ahead(b), 1);
  assert.equal(client.ahead(a), 0);
  client.release(a);
  assert.equal(client.ahead(b), 0);
  client.release(b);
});

test("并发 generate 串行：第二个请求必须等第一个响应结束才发出", async () => {
  const arrivals: number[] = [];
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => (releaseFirst = resolve));
  serve((_item, respond) => {
    arrivals.push(arrivals.length + 1);
    if (arrivals.length === 1) {
      // 第一张先挂住不响应，等测试放行；第二张来了立刻答。
      void gate.then(() => respond(200, okBody));
    } else {
      respond(200, okBody);
    }
  });

  const client = new ImageGenClient();
  const t1 = client.reserve();
  const t2 = client.reserve();
  const p1 = client.generate(t1, { prompt: "第一张" });
  const p2 = client.generate(t2, { prompt: "第二张" });

  // 第一个请求已到达；再等一拍确认第二个没有偷跑。
  await waitUntil(() => arrivals.length === 1);
  await delay(150);
  assert.equal(arrivals.length, 1);

  // 放行第一个响应后，第二个才开始。
  releaseFirst();
  await waitUntil(() => arrivals.length === 2);
  await Promise.all([p1, p2]);
  // 两张都结束后名额归还。
  assert.equal(client.queued, 0);
});

test("concurrency=2 时两个请求真并行：两个都到达 server 之后才各自响应", async () => {
  const prev = config.gen.concurrency;
  config.gen.concurrency = 2;
  const pending: Array<() => void> = [];
  try {
    const arrivals: number[] = [];
    // 两个请求都到齐后才统一响应：若是串行，第二个永远到不了，waitUntil 会超时。
    serve((_item, respond) => {
      arrivals.push(arrivals.length + 1);
      pending.push(() => respond(200, okBody));
      if (arrivals.length === 2) for (const done of pending.splice(0)) done();
    });

    const client = new ImageGenClient();
    const t1 = client.reserve();
    const t2 = client.reserve();
    const p1 = client.generate(t1, { prompt: "第一张" });
    const p2 = client.generate(t2, { prompt: "第二张" });

    try {
      await waitUntil(() => arrivals.length === 2);
      await Promise.all([p1, p2]);
      assert.equal(arrivals.length, 2);
      assert.equal(client.queued, 0);
    } finally {
      // 失败路径兜底：把仍挂着的请求放行，避免 server.close 卡在未完成的连接上。
      for (const done of pending.splice(0)) done();
      await Promise.allSettled([p1, p2]);
    }
  } finally {
    config.gen.concurrency = prev;
  }
});

test("热扩容只在下一次 releaseSlot 生效：改配置不会让等待者立刻偷跑", async () => {
  const prev = config.gen.concurrency;
  config.gen.concurrency = 1;
  const pending: Array<() => void> = [];
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => (releaseFirst = resolve));
  const client = new ImageGenClient();
  let p1: Promise<unknown> | undefined;
  let p2: Promise<unknown> | undefined;
  try {
    const arrivals: number[] = [];
    serve((_item, respond) => {
      arrivals.push(arrivals.length + 1);
      if (arrivals.length === 1) void gate.then(() => respond(200, okBody));
      else {
        pending.push(() => respond(200, okBody));
        for (const done of pending.splice(0)) done();
      }
    });

    p1 = client.generate(client.reserve(), { prompt: "第一张" });
    p2 = client.generate(client.reserve(), { prompt: "第二张" });

    // concurrency=1：第一张在跑，第二张进 FIFO 等待。
    await waitUntil(() => arrivals.length === 1);
    await delay(150);
    assert.equal(arrivals.length, 1);

    // 扩容到 2 不会唤醒已排队的等待者（槽位只在 releaseSlot 里派发）。
    config.gen.concurrency = 2;
    await delay(150);
    assert.equal(arrivals.length, 1);

    // 第一张结束后 releaseSlot 派发槽位，第二张才发出。
    releaseFirst();
    await waitUntil(() => arrivals.length === 2);
    await Promise.all([p1, p2]);
    assert.equal(client.queued, 0);
  } finally {
    releaseFirst();
    for (const done of pending.splice(0)) done();
    await Promise.allSettled([p1, p2]);
    config.gen.concurrency = prev;
  }
});

test("未知 output_format 时按字节魔数兜底推断 MIME", async () => {
  const prev = config.gen.outputFormat;
  config.gen.outputFormat = "gifx"; // 不在映射表里
  try {
    const captured = serve((_item, respond) => respond(200, okBody));
    const client = new ImageGenClient();
    const image = await client.generate(client.reserve(), { prompt: "x" });
    assert.equal(image.mime, "image/png"); // sniffMime 按 PNG 魔数识别
    assert.equal(JSON.parse(captured[0]!.body.toString("utf8")).output_format, "gifx");
  } finally {
    config.gen.outputFormat = prev;
  }
});

test("b64_json 缺失时抛 ImageGenError，失败也归还名额", async () => {
  serve((_item, respond) => respond(200, JSON.stringify({ data: [] })));
  const client = new ImageGenClient();
  await assert.rejects(
    client.generate(client.reserve(), { prompt: "x" }),
    (error: unknown) => error instanceof ImageGenError && /b64_json/.test((error as Error).message),
  );
  assert.equal(client.queued, 0);
});

test("超过 GEN_MAX_BYTES 时抛 ImageGenError", async () => {
  const bigB64 = Buffer.alloc(65, 1).toString("base64");
  serve((_item, respond) => respond(200, JSON.stringify({ data: [{ b64_json: bigB64 }] })));
  const client = new ImageGenClient();
  await assert.rejects(
    client.generate(client.reserve(), { prompt: "大图" }),
    (error: unknown) => error instanceof ImageGenError && /上限/.test((error as Error).message),
  );
  assert.equal(client.queued, 0);
});

test("非 2xx：错误文案含状态码、长度受限、不含完整响应体", async () => {
  const noise = "x".repeat(500);
  serve((_item, respond) => respond(503, JSON.stringify({ error: { message: noise } })));
  const client = new ImageGenClient();
  await assert.rejects(
    client.generate(client.reserve(), { prompt: "x" }),
    (error: unknown) => {
      assert.ok(error instanceof ImageGenError);
      const message = (error as Error).message;
      assert.match(message, /503/);
      assert.ok(message.length < 200);
      assert.ok(!message.includes(noise));
      return true;
    },
  );
  assert.equal(client.queued, 0);
});

test("output_compression：默认 85 恒发送、配了按数字规整", () => {
  // 未设 env：默认 85，JSON 里是数字、multipart 里是字符串，一律发送。
  assert.equal(config.gen.outputCompression, "85");
  assert.equal(buildGenerationBody("p").output_compression, 85);
  assert.equal(buildEditForm("p", { bytes: Buffer.from("r"), mime: "image/png" }).get("output_compression"), "85");

  const prev = config.gen.outputCompression;
  config.gen.outputCompression = "080";
  try {
    // JSON 里是数字 80（"080" 规整）；multipart 里是字符串 "80"。
    assert.equal(buildGenerationBody("p").output_compression, 80);
    assert.equal(buildEditForm("p", { bytes: Buffer.from("r"), mime: "image/png" }).get("output_compression"), "80");
  } finally {
    config.gen.outputCompression = prev;
  }
});
