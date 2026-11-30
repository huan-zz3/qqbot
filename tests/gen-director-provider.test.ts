/**
 * gen-director-provider.test.ts —— 导演在「收图的 provider」下的行为。
 *
 * 与 gen-director.test.ts 分开：那边在模块顶层把 provider 固定成默认 deepseek，
 * 这里需要 LLM_PROVIDER=commandcode（supportsImages=true），必须各自独立进程上下文
 * （node:test 每个文件一个进程），故单独成文件。
 *
 * 覆盖：
 * - shouldSkipDirector(true) === false：收图 provider 不跳过导演；
 * - runDirector 带参考图时请求体含 image_url 块，且端点/模型/密钥随 commandcode 走。
 */
import assert from "node:assert/strict";
import http from "node:http";
import { after, test } from "node:test";

// 本地 server：接住导演请求并回一个合法响应。
const server = http.createServer();
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;

// 必须在动态 import 之前设置（config.js / providers 在 import 时读取）。
process.env.GEN_ENABLED = "true";
process.env.GEN_API_BASE_URL = `http://127.0.0.1:${port}`;
process.env.LLM_PROVIDER = "commandcode";
process.env.COMMANDCODE_BASE_URL = `http://127.0.0.1:${port}`;
process.env.COMMANDCODE_API_KEY = "cc-key";

const { shouldSkipDirector, runDirector } = await import("../src/gen/director.js");

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

type Captured = { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer };

/** 替换 server 的 handler：捕获请求并按固定 JSON 响应。 */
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

test("commandcode 收图：带参考图不跳过导演", () => {
  assert.equal(shouldSkipDirector(true), false);
  assert.equal(shouldSkipDirector(false), false);
});

test("commandcode 带参考图：请求体含 image_url 块，密钥/端点随 provider", async () => {
  const captured = serve((_item, respond) =>
    respond(200, JSON.stringify({ choices: [{ message: { content: "a cat" }, finish_reason: "stop" }] })),
  );
  const bytes = Buffer.from("fake-png-bytes");
  const prompt = await runDirector({
    styleText: "水墨淡彩",
    userPrompt: "一只猫",
    reference: { bytes, mime: "image/png" },
  });
  assert.equal(prompt, "a cat");
  assert.equal(captured.length, 1);
  const req = captured[0]!;
  assert.equal(req.url, "/chat/completions");
  assert.equal(req.headers.authorization, "Bearer cc-key");
  const body = JSON.parse(req.body.toString("utf8"));
  const blocks = body.messages[1].content as Array<{ type: string; image_url?: { url: string } }>;
  assert.equal(blocks[0]!.type, "image_url");
  assert.equal(blocks[0]!.image_url!.url, `data:image/png;base64,${bytes.toString("base64")}`);
});
