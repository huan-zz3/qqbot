/**
 * llm.test.ts —— src/llm/chat.js 的工具循环与 JSON 模式测试。
 *
 * 覆盖：
 * - chatWithTools：执行工具并把结果回填给模型，返回最终文本；请求体 model 固定
 *   deepseek-flash、默认温度 1.1；前序 assistant 回合的 reasoning_content
 *   必须原样回传（DeepSeek 挂工具时的硬性要求，否则接口 400）；
 * - 工具按组各自独立计轮：某组用满只撤该组并注入「该组不可用」提示，各组都用满才注入
 *   「纯文本作答」收尾指令；收尾轮若模型仍返回 tool_calls，不再执行，直接取其文本内容收尾；
 * - 终局工具语义：命中即结束循环（只采纳第一个终局调用），常驻挂载、不占任何组的额度，
 *   与可执行普通工具同轮出现时忽略终局（回填合成的「本轮未采用」tool 消息）先执行普通工具；
 * - 工具参数不是合法 JSON 时，把错误文本作为工具结果交回模型而非抛错；
 * - completeJson：解析失败重试一次，两次都失败才抛错；JSON 调用不提交 temperature。
 *
 * 说明：globalThis.fetch 全部 mock，不触网；env 必须在动态 import 之前设置。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

// 必须在 import chat.js 之前设置（config.ts 在 import 时读取）。默认 provider 是 deepseek。
process.env.DEEPSEEK_API_KEY = "test-key";

// 动态引入被测模块（env 已生效）。
const { chatWithTools, completeJson } = await import("../src/llm/chat.js");

// 请求体形状：仅声明本测试断言用到的字段（tests 不做类型检查）。
type Body = { model: string; messages: any[]; tools?: unknown[]; thinking: { type: string }; temperature?: number };

// 取请求体里挂载的工具名列表；未挂工具时为空数组。
const toolNames = (body: Body): string[] => ((body.tools ?? []) as any[]).map((tool) => tool.function.name);

// 终局工具定义（调用方会传 send_reply；这里同形状，便于断言常驻挂载与参数回传）。
const terminalTool = (name = "send_reply") => ({
  type: "function" as const,
  function: {
    name,
    description: "给出最终回复",
    parameters: {
      type: "object",
      properties: { text: { type: "string" }, stickers: { type: "array", items: { type: "integer" } } },
      required: ["text"],
    },
  },
});

// 用一串预设响应 mock fetch，并按顺序捕获每次请求的 JSON body 供断言。
function mockFetch(responses: unknown[]): Body[] {
  const bodies: Body[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Body);
    // 每个请求按顺序弹出一个预设响应。
    const next = responses.shift();
    return new Response(JSON.stringify(next), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return bodies;
}

// 构造一个搜索工具：handler 记录 query 并返回固定结果，用于观察工具循环。
const searchTool = (log: string[]) => ({
  definition: {
    type: "function" as const,
    function: { name: "search", description: "search", parameters: { type: "object", properties: {} } },
  },
  handler: async (args: Record<string, unknown>) => {
    log.push(String(args.query));
    return "结果: 42";
  },
});

// 构造一个工具组：默认组名 search、展示名「联网搜索」，便于单独断言各组独立计轮。
const groupOf = (tools: unknown[], maxRounds: number, name = "search") => ({
  name,
  label: name === "search" ? "联网搜索" : name,
  tools,
  maxRounds,
});

/**
 * 完整工具循环：第一轮模型返回 reasoning_content + search 工具调用，
 * 第二轮给出最终文本。断言：
 * - 返回文本来自第二轮，handler 收到解析后的 query；
 * - 请求体 model 恒为 deepseek-flash、默认 temperature 1.1；
 * - 第二次请求里 assistant 回合的 reasoning_content 与 tool_calls 原样回传，
 *   工具结果以对应 tool_call_id 的 tool 消息回填
 *   （reasoning_content 不回传会被 DeepSeek 以 400 拒绝）。
 */
test("runs tools and passes reasoning_content back", async () => {
  // 预设两轮响应：先工具调用，再最终答复。
  const bodies = mockFetch([
    {
      choices: [
        {
          message: {
            content: "",
            reasoning_content: "需要查一下",
            tool_calls: [{ id: "c1", type: "function", function: { name: "search", arguments: '{"query":"答案"}' } }],
          },
        },
      ],
    },
    { choices: [{ message: { content: "答案是42", reasoning_content: "查到了" } }] },
  ]);
  // 记录工具 handler 实际收到的查询词。
  const log: string[] = [];
  const { text } = await chatWithTools([{ role: "user", content: "问题" }], [groupOf([searchTool(log)], 2)]);

  // 最终返回第二轮的文本。
  assert.equal(text, "答案是42");
  // handler 收到了解析后的 query 参数。
  assert.deepEqual(log, ["答案"]);
  // 默认 provider（deepseek）的默认模型名。
  assert.equal(bodies[0]!.model, "deepseek-flash");
  // 工具循环使用默认采样温度 1.1。
  assert.equal(bodies[0]!.temperature, 1.1);
  // 第二次请求的完整消息序列。
  const second = bodies[1]!.messages;
  assert.equal(second[1].role, "assistant");
  // assistant 回合的 reasoning_content 原样回传。
  assert.equal(second[1].reasoning_content, "需要查一下");
  // tool_calls 的 id 也原样保留。
  assert.equal(second[1].tool_calls[0].id, "c1");
  // 工具结果以 role=tool、匹配的 tool_call_id 回填。
  assert.deepEqual(second[2], { role: "tool", tool_call_id: "c1", content: "结果: 42" });
});

// 请求体 key 顺序：messages 每批都变，必须排在 tools 等静态字段之后（前缀缓存）；
// SDK 的 FallbackEncoder 是裸 JSON.stringify，不重排 key，故 wire bytes 顺序即构造顺序。
test("serializes tools before messages for prefix caching", async () => {
  let raw = "";
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    raw = String(init.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: "好" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    await chatWithTools([{ role: "user", content: "q" }], [groupOf([searchTool([])], 2)]);
  } finally {
    globalThis.fetch = original;
  }
  assert.ok(raw.indexOf('"tools"') > -1);
  assert.ok(raw.indexOf('"tools"') < raw.indexOf('"messages"'));
});

/**
 * 工具组轮数上限：该组 maxRounds=2，前两轮照常提供工具；
 * 第三轮请求体不再携带 tools，迫使模型收尾给出文本「好」。
 */
test("stops offering tools after the round limit", async () => {
  // 一个永远要求调用工具的响应。
  const call = {
    choices: [
      { message: { content: "", tool_calls: [{ id: "c", type: "function", function: { name: "search", arguments: "{}" } }] } },
    ],
  };
  // 预设 3 轮响应：工具调用、工具调用、最终文本。
  const bodies = mockFetch([call, call, { choices: [{ message: { content: "好" } }] }]);
  const { text } = await chatWithTools([{ role: "user", content: "q" }], [groupOf([searchTool([])], 2)]);
  assert.equal(text, "好");
  // 一共发了 3 次请求。
  assert.equal(bodies.length, 3);
  // 前两轮请求体里带 tools。
  assert.ok(bodies[0]!.tools && bodies[1]!.tools);
  // 超过上限后不再提供任何工具组（未传终局工具，故不挂任何工具）。
  assert.deepEqual(toolNames(bodies[2]!), []);
  // 收尾轮额外注入一条 user 收尾指令（明确要求纯文本作答）。
  assert.equal(bodies[2]!.messages.at(-1).role, "user");
  assert.match(bodies[2]!.messages.at(-1).content, /工具调用次数已用尽/);
});

/**
 * 收尾轮模型不守规矩、仍返回 tool_calls 时：不再执行（额度已用尽），
 * 直接取其文本内容收尾，保证循环终止、工具 handler 不被多调。
 */
test("ignores tool calls returned after the round limit", async () => {
  // 一个永远要求调用工具的响应（收尾轮也带上一段文本）。
  const call = {
    choices: [
      { message: { content: "还想调", tool_calls: [{ id: "c", type: "function", function: { name: "search", arguments: "{}" } }] } },
    ],
  };
  const bodies = mockFetch([call, call, call]);
  const log: string[] = [];
  const { text } = await chatWithTools([{ role: "user", content: "q" }], [groupOf([searchTool(log)], 2)]);
  // 收尾轮的文本内容被采用。
  assert.equal(text, "还想调");
  // 总共 3 次请求；前两轮执行了工具，收尾轮的调用被忽略。
  assert.equal(bodies.length, 3);
  assert.equal(log.length, 2);
});

/**
 * 工具参数是畸形 JSON（"{oops"）时不抛错：
 * 错误文案「工具参数不是合法 JSON」作为工具结果回填，模型随后给出「ok」。
 */
test("bad tool arguments are reported to the model instead of throwing", async () => {
  // 第一轮返回 arguments 无法解析为 JSON 的工具调用。
  const bodies = mockFetch([
    { choices: [{ message: { content: null, tool_calls: [{ id: "x", type: "function", function: { name: "search", arguments: "{oops" } }] } }] },
    { choices: [{ message: { content: "ok" } }] },
  ]);
  // 参数非法不中断循环，最终仍拿到文本回复。
  const { text } = await chatWithTools([{ role: "user", content: "q" }], [groupOf([searchTool([])], 2)]);
  assert.equal(text, "ok");
  // 回填给模型的最后一条消息是错误提示。
  assert.equal(bodies[1]!.messages.at(-1).content, "工具参数不是合法 JSON");
});

// 构造一个指定名字的工具：handler 记录被调用并返回固定结果，用于观察两组独立计轮。
const namedTool = (name: string, log: string[]) => ({
  definition: {
    type: "function" as const,
    function: { name, description: name, parameters: { type: "object", properties: {} } },
  },
  handler: async () => {
    log.push(name);
    return `结果: ${name}`;
  },
});

/**
 * 两组各自独立计轮：搜索组 maxRounds=1、opencode 组 maxRounds=1。
 * - 第 1 轮两组都挂上，模型只调搜索 → 搜索用满；
 * - 第 2 轮只挂 opencode（搜索被撤），并注入「联网搜索不可用」提示；
 * - 第 3 轮两组都用满，注入「纯文本作答」收尾指令、不再挂工具。
 */
test("counts tool rounds per group independently", async () => {
  const calls = [
    { choices: [{ message: { content: "", tool_calls: [{ id: "s", type: "function", function: { name: "search", arguments: "{}" } }] } }] },
    { choices: [{ message: { content: "", tool_calls: [{ id: "o", type: "function", function: { name: "opencode", arguments: "{}" } }] } }] },
    { choices: [{ message: { content: "好" } }] },
  ];
  const bodies = mockFetch(calls);
  const { text } = await chatWithTools([{ role: "user", content: "q" }], [
    groupOf([namedTool("search", [])], 1),
    groupOf([namedTool("opencode", [])], 1, "opencode"),
  ]);
  assert.equal(text, "好");
  assert.equal(bodies.length, 3);
  // 第 1 轮两组都挂。
  const first = toolNames(bodies[0]!);
  assert.deepEqual(first.sort(), ["opencode", "search"]);
  // 第 2 轮搜索已撤，只剩 opencode，并注入该组不可用提示。
  const second = toolNames(bodies[1]!);
  assert.deepEqual(second, ["opencode"]);
  assert.match(bodies[1]!.messages.at(-1).content, /联网搜索 本轮已用完调用次数/);
  // 第 3 轮两组都用满：不再挂任何工具组（未传终局工具），注入纯文本收尾指令。
  assert.deepEqual(toolNames(bodies[2]!), []);
  assert.match(bodies[2]!.messages.at(-1).content, /工具调用次数已用尽/);
});

/**
 * 同一轮同时调用两组时，两组计数各 +1：两组 maxRounds 均为 1，
 * 第 1 轮一次调用两组，第 2 轮即全部用满、不再挂工具。
 */
test("a round calling both groups advances both counters", async () => {
  const both = {
    choices: [
      {
        message: {
          content: "",
          tool_calls: [
            { id: "s", type: "function", function: { name: "search", arguments: "{}" } },
            { id: "o", type: "function", function: { name: "opencode", arguments: "{}" } },
          ],
        },
      },
    ],
  };
  const bodies = mockFetch([both, { choices: [{ message: { content: "好" } }] }]);
  const log: string[] = [];
  const { text } = await chatWithTools([{ role: "user", content: "q" }], [
    groupOf([namedTool("search", log)], 1),
    groupOf([namedTool("opencode", log)], 1, "opencode"),
  ]);
  assert.equal(text, "好");
  // 两组各执行一次。
  assert.deepEqual(log.sort(), ["opencode", "search"]);
  // 第 2 轮两组都已用满：不再挂任何工具组（未传终局工具）。
  assert.deepEqual(toolNames(bodies[1]!), []);
});

/**
 * 调用已用尽组的工具：不真正执行（handler 不再被调），且因本轮没有可执行调用，
 * 直接取文本收尾以保证循环终止。
 */
test("does not execute calls to an exhausted group and finalizes", async () => {
  const callSearch = {
    choices: [{ message: { content: "", tool_calls: [{ id: "s", type: "function", function: { name: "search", arguments: "{}" } }] } }],
  };
  // 第 2 轮模型无视提示、仍调用已用尽的搜索，并带上一段文本。
  const callSearchAgain = {
    choices: [{ message: { content: "算了", tool_calls: [{ id: "s2", type: "function", function: { name: "search", arguments: "{}" } }] } }],
  };
  const bodies = mockFetch([callSearch, callSearchAgain]);
  const log: string[] = [];
  const { text } = await chatWithTools([{ role: "user", content: "q" }], [
    groupOf([namedTool("search", log)], 1),
    groupOf([namedTool("opencode", log)], 1, "opencode"),
  ]);
  // 已用尽组的调用被忽略，直接取其文本收尾。
  assert.equal(text, "算了");
  assert.equal(bodies.length, 2);
  // handler 只在第 1 轮被调用一次。
  assert.deepEqual(log, ["search"]);
});

/**
 * 终局工具：只调用它、没有普通工具时，只发一次请求就结束，
 * 参数解析成 terminalArgs 返回，text 为空串；终局工具与普通工具同时挂载。
 */
test("adopts a terminal call immediately and returns its parsed arguments", async () => {
  const bodies = mockFetch([
    {
      choices: [
        {
          message: {
            content: "",
            tool_calls: [
              { id: "t", type: "function", function: { name: "send_reply", arguments: '{"text":"好","stickers":[1,2]}' } },
            ],
          },
        },
      ],
    },
  ]);
  const result = await chatWithTools(
    [{ role: "user", content: "q" }],
    [groupOf([namedTool("search", [])], 2)],
    terminalTool(),
  );
  // 命中终局即返回，不再发下一次请求。
  assert.equal(bodies.length, 1);
  assert.deepEqual(result.terminalArgs, { text: "好", stickers: [1, 2] });
  assert.equal(result.text, "");
  // 终局工具与普通工具同时挂载。
  assert.deepEqual(toolNames(bodies[0]!).sort(), ["search", "send_reply"]);
});

/**
 * 终局调用与普通工具同轮：忽略终局（不解析参数）、真正执行普通工具，
 * 给被忽略的终局调用回填合成 tool 消息，下一轮再采用终局。
 */
test("ignores a terminal call that shares a round with executable tools", async () => {
  const log: string[] = [];
  const bodies = mockFetch([
    {
      choices: [
        {
          message: {
            content: "",
            reasoning_content: "先查再回",
            tool_calls: [
              { id: "s1", type: "function", function: { name: "search", arguments: '{"query":"x"}' } },
              { id: "t1", type: "function", function: { name: "send_reply", arguments: '{"text":"太早"}' } },
            ],
          },
        },
      ],
    },
    {
      choices: [
        {
          message: {
            content: "",
            tool_calls: [{ id: "t2", type: "function", function: { name: "send_reply", arguments: '{"text":"最终"}' } }],
          },
        },
      ],
    },
  ]);
  const result = await chatWithTools(
    [{ role: "user", content: "q" }],
    [groupOf([searchTool(log)], 2)],
    terminalTool(),
  );
  // 普通工具被真正执行。
  assert.deepEqual(log, ["x"]);
  assert.equal(bodies.length, 2);
  // 第二次请求里：搜索有正常结果，被忽略的终局调用有固定的合成 tool 消息。
  const second = bodies[1]!.messages;
  // assistant 回合的 reasoning_content 原样回传（挂工具时 DeepSeek 的硬性要求，否则 400）。
  const assistant = second.find((m) => m.role === "assistant");
  assert.equal(assistant.reasoning_content, "先查再回");
  assert.equal(second.find((m) => m.role === "tool" && m.tool_call_id === "s1").content, "结果: 42");
  assert.equal(
    second.find((m) => m.role === "tool" && m.tool_call_id === "t1").content,
    "send_reply 本轮未采用：请先等其它工具结果返回，再单独调用 send_reply。",
  );
  // 第二轮采用终局。
  assert.deepEqual(result.terminalArgs, { text: "最终" });
});

/**
 * 方案 A 真实语义（generate_image 与终局同轮）：第一轮 assistant 同时返回
 * generate_image 与 send_reply 的 tool_calls。
 * - generate_image 先真正执行（handler 恰好调用一次），终局调用被忽略并回填「本轮未采用」；
 * - 循环继续，第二轮 assistant 只返回 send_reply，终局参数取自该轮（text=好的）；
 * - image 组一轮封顶，第二轮请求只剩常驻的 send_reply。
 */
test("defers send_reply when generate_image shares its round, then adopts the next terminal call", async () => {
  const log: string[] = [];
  // 生图工具：记录被调用次数，返回 image-gen.ts handler 约定的成功文案。
  const genImageTool = {
    definition: {
      type: "function" as const,
      function: { name: "generate_image", description: "画图", parameters: { type: "object", properties: {} } },
    },
    handler: async () => {
      log.push("generate_image");
      return "图片已生成（风格：pixel），会随你下一次 send_reply 的文字一起发出。";
    },
  };
  const bodies = mockFetch([
    {
      choices: [
        {
          message: {
            content: "",
            tool_calls: [
              { id: "g1", type: "function", function: { name: "generate_image", arguments: '{"prompt":"一只猫","style":"pixel"}' } },
              { id: "t1", type: "function", function: { name: "send_reply", arguments: '{"text":"太早"}' } },
            ],
          },
        },
      ],
    },
    {
      choices: [
        {
          message: {
            content: "",
            tool_calls: [{ id: "t2", type: "function", function: { name: "send_reply", arguments: '{"text":"好的"}' } }],
          },
        },
      ],
    },
  ]);
  const result = await chatWithTools(
    [{ role: "user", content: "画一只猫" }],
    [groupOf([genImageTool], 1, "image")],
    terminalTool(),
  );
  // generate_image 只在第一轮执行一次。
  assert.equal(log.length, 1);
  // 循环继续：第二次请求才采用单独的终局调用。
  assert.equal(bodies.length, 2);
  assert.deepEqual(result.terminalArgs, { text: "好的" });
  // 第一轮回填：generate_image 有真实结果，被忽略的终局是「本轮未采用」合成内容。
  const second = bodies[1]!.messages;
  assert.equal(
    second.find((m) => m.role === "tool" && m.tool_call_id === "g1").content,
    "图片已生成（风格：pixel），会随你下一次 send_reply 的文字一起发出。",
  );
  assert.match(second.find((m) => m.role === "tool" && m.tool_call_id === "t1").content, /本轮未采用/);
  // image 组一轮封顶：第二轮只剩常驻的 send_reply。
  assert.deepEqual(toolNames(bodies[1]!), ["send_reply"]);
});

/**
 * 全部组额度用尽后，终局工具仍挂在请求体里，收尾提示也点名终局工具。
 */
test("keeps the terminal tool offered after all groups are exhausted", async () => {
  const callSearch = {
    choices: [
      { message: { content: "", tool_calls: [{ id: "s", type: "function", function: { name: "search", arguments: "{}" } }] } },
    ],
  };
  const bodies = mockFetch([
    callSearch,
    {
      choices: [
        {
          message: {
            content: "",
            tool_calls: [{ id: "t", type: "function", function: { name: "send_reply", arguments: '{"text":"答"}' } }],
          },
        },
      ],
    },
  ]);
  const result = await chatWithTools([{ role: "user", content: "q" }], [groupOf([searchTool([])], 1)], terminalTool());
  // 用尽后唯一挂着的工具就是终局工具。
  assert.deepEqual(toolNames(bodies[1]!), ["send_reply"]);
  // 收尾提示提到 send_reply。
  assert.match(bodies[1]!.messages.at(-1).content, /send_reply/);
  assert.deepEqual(result.terminalArgs, { text: "答" });
});

/**
 * 终局调用的 arguments 不是合法 JSON：terminalArgs 为 undefined，不抛错。
 */
test("terminal arguments that are not valid JSON yield undefined without throwing", async () => {
  mockFetch([
    {
      choices: [
        {
          message: {
            content: "",
            tool_calls: [{ id: "t", type: "function", function: { name: "send_reply", arguments: "{oops" } }],
          },
        },
      ],
    },
  ]);
  const result = await chatWithTools([{ role: "user", content: "q" }], [], terminalTool());
  assert.equal(result.terminalArgs, undefined);
  assert.equal(result.text, "");
});

/**
 * 不传终局工具时，额度用尽的收尾文案保持旧文案（回归保护）。
 */
test("keeps the plain-text quota notice when no terminal tool is provided", async () => {
  const call = {
    choices: [
      { message: { content: "", tool_calls: [{ id: "c", type: "function", function: { name: "search", arguments: "{}" } }] } },
    ],
  };
  const bodies = mockFetch([call, { choices: [{ message: { content: "好" } }] }]);
  const { text } = await chatWithTools([{ role: "user", content: "q" }], [groupOf([searchTool([])], 1)]);
  assert.equal(text, "好");
  const notice = bodies[1]!.messages.at(-1).content;
  assert.match(notice, /不再提供任何工具/);
  assert.match(notice, /直接用文字回答/);
  assert.doesNotMatch(notice, /send_reply/);
  assert.deepEqual(toolNames(bodies[1]!), []);
});

/**
 * completeJson 的失败重试与参数约定：
 * - 第一次输出畸形 JSON，重试一次后成功（共 2 次请求），返回解析结果；
 * - JSON 模式不提交 temperature 字段；
 * - 连续两次都解析失败时把解析错误抛给调用方。
 */
test("JSON extraction retries once on malformed output and uses default temperature", async () => {
  // 第一次畸形（缺逗号）、第二次合法。
  const bodies = mockFetch([
    { choices: [{ message: { content: '{"people":[{"user_id":1 "facts":[]}]}' } }] },
    { choices: [{ message: { content: '{"people":[]}' } }] },
  ]);
  // 重试后返回解析结果。
  assert.deepEqual(await completeJson("sys json", "user"), { people: [] });
  // 一共请求了两次：失败 + 重试。
  assert.equal(bodies.length, 2);
  // JSON 调用不提交 temperature。
  assert.equal(bodies[0]!.temperature, undefined);

  // 两次都畸形 → 最终 reject。
  mockFetch([{ choices: [{ message: { content: "{bad" } }] }, { choices: [{ message: { content: "{bad" } }] }]);
  await assert.rejects(completeJson("sys json", "user"));
});

/**
 * 请求体的 provider 专有字段：
 * - 默认 deepseek：含 thinking.type=disabled（默认思考 off），不含 reasoning_effort；
 * - 切到 commandcode：含 reasoning_effort=off，不含 thinking。
 * resolveLlm 每次请求现读 process.env，故可直接改 env 而不必重新 import。
 */
test("provider-specific reasoning fields are sent as-is", async () => {
  // 默认 deepseek：thinking=disabled。
  const deepseekBodies = mockFetch([{ choices: [{ message: { content: "好" } }] }]);
  await chatWithTools([{ role: "user", content: "q" }]);
  assert.deepEqual((deepseekBodies[0] as unknown as Record<string, unknown>).thinking, { type: "disabled" });
  assert.equal("reasoning_effort" in (deepseekBodies[0] as unknown as Record<string, unknown>), false);

  // 切到 commandcode：reasoning_effort=off，且没有 thinking。
  const prevProvider = process.env.LLM_PROVIDER;
  const prevKey = process.env.COMMANDCODE_API_KEY;
  process.env.LLM_PROVIDER = "commandcode";
  process.env.COMMANDCODE_API_KEY = "test-key";
  try {
    const ccBodies = mockFetch([{ choices: [{ message: { content: "好" } }] }]);
    await chatWithTools([{ role: "user", content: "q" }]);
    const body = ccBodies[0] as unknown as Record<string, unknown>;
    assert.equal(body.reasoning_effort, "off");
    assert.equal("thinking" in body, false);
  } finally {
    if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
    else process.env.LLM_PROVIDER = prevProvider;
    if (prevKey === undefined) delete process.env.COMMANDCODE_API_KEY;
    else process.env.COMMANDCODE_API_KEY = prevKey;
  }
});

/**
 * local provider 的静态附加字段：请求体必须带 strata_checkpoint=false，
 * 且 messages 仍是最后一个 key（前缀缓存布局：静态段在前、messages 在后）。
 * LOCAL_BASE_URL 指向非私网假端点，避免命中 proxy.ts 的直连 dispatcher 分支而绕过 mock。
 */
test("local provider 的请求体带 strata_checkpoint=false，messages 仍是最后一个 key", async () => {
  const prevProvider = process.env.LLM_PROVIDER;
  const prevBaseUrl = process.env.LOCAL_BASE_URL;
  const prevReasoning = process.env.LLM_REASONING;
  process.env.LLM_PROVIDER = "local";
  process.env.LOCAL_BASE_URL = "https://local.test/v1";
  delete process.env.LLM_REASONING;
  try {
    const bodies = mockFetch([{ choices: [{ message: { content: "好" } }] }]);
    await chatWithTools([{ role: "user", content: "q" }]);
    const body = bodies[0] as unknown as Record<string, unknown>;
    assert.equal(body.strata_checkpoint, false);
    assert.equal(Object.keys(body).at(-1), "messages");
  } finally {
    if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
    else process.env.LLM_PROVIDER = prevProvider;
    if (prevBaseUrl === undefined) delete process.env.LOCAL_BASE_URL;
    else process.env.LOCAL_BASE_URL = prevBaseUrl;
    if (prevReasoning === undefined) delete process.env.LLM_REASONING;
    else process.env.LLM_REASONING = prevReasoning;
  }
});

/**
 * 非默认思考档位：commandcode 下 LLM_REASONING=medium 应原样进入 reasoning_effort，
 * 且不夹带 deepseek 的 thinking 字段（覆盖「env 现读 → spread 进 body」的接线）。
 */
test("commandcode + LLM_REASONING=medium：请求体带 reasoning_effort=medium 且无 thinking", async () => {
  const prevProvider = process.env.LLM_PROVIDER;
  const prevKey = process.env.COMMANDCODE_API_KEY;
  const prevReasoning = process.env.LLM_REASONING;
  process.env.LLM_PROVIDER = "commandcode";
  process.env.COMMANDCODE_API_KEY = "test-key";
  process.env.LLM_REASONING = "medium";
  try {
    const bodies = mockFetch([{ choices: [{ message: { content: "好" } }] }]);
    await chatWithTools([{ role: "user", content: "q" }]);
    const body = bodies[0] as unknown as Record<string, unknown>;
    assert.equal(body.reasoning_effort, "medium");
    assert.equal("thinking" in body, false);
  } finally {
    if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
    else process.env.LLM_PROVIDER = prevProvider;
    if (prevKey === undefined) delete process.env.COMMANDCODE_API_KEY;
    else process.env.COMMANDCODE_API_KEY = prevKey;
    if (prevReasoning === undefined) delete process.env.LLM_REASONING;
    else process.env.LLM_REASONING = prevReasoning;
  }
});

/**
 * opencode-go 请求接线：
 * - 请求体 model 取默认 deepseek-v4.1-flash，reasoning_effort=off 翻译成 "none"，无 thinking；
 * - 请求头带 x-opencode-session（与 PROVIDERS 中的固定 UUID 一致）、自定义 User-Agent、Bearer key。
 */
test("opencode-go provider 的请求体与请求头接线", async () => {
  const { PROVIDERS } = await import("../src/llm/providers.js");
  const expectedSession = PROVIDERS["opencode-go"]!.extraHeaders!["x-opencode-session"]!;

  const prevProvider = process.env.LLM_PROVIDER;
  const prevKey = process.env.OPENCODE_GO_API_KEY;
  const prevBaseUrl = process.env.OPENCODE_GO_BASE_URL;
  const prevReasoning = process.env.LLM_REASONING;
  process.env.LLM_PROVIDER = "opencode-go";
  process.env.OPENCODE_GO_API_KEY = "test-key";
  process.env.OPENCODE_GO_BASE_URL = "https://opencode-go.test/v1";
  process.env.LLM_REASONING = "off";

  const captures: Array<{ body: Record<string, unknown>; headers: Headers }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    captures.push({ body: JSON.parse(String(init.body)) as Record<string, unknown>, headers: new Headers(init.headers) });
    return new Response(JSON.stringify({ choices: [{ message: { content: "好" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    await chatWithTools([{ role: "user", content: "q" }]);
    process.env.LLM_REASONING = "high";
    await chatWithTools([{ role: "user", content: "q" }]);
  } finally {
    globalThis.fetch = original;
    if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
    else process.env.LLM_PROVIDER = prevProvider;
    if (prevKey === undefined) delete process.env.OPENCODE_GO_API_KEY;
    else process.env.OPENCODE_GO_API_KEY = prevKey;
    if (prevBaseUrl === undefined) delete process.env.OPENCODE_GO_BASE_URL;
    else process.env.OPENCODE_GO_BASE_URL = prevBaseUrl;
    if (prevReasoning === undefined) delete process.env.LLM_REASONING;
    else process.env.LLM_REASONING = prevReasoning;
  }

  assert.equal(captures.length, 2);
  const off = captures[0]!;
  assert.equal(off.body.model, "deepseek-v4.1-flash");
  assert.equal(off.body.reasoning_effort, "none");
  assert.equal("thinking" in off.body, false);
  const headers = off.headers;
  assert.equal(headers.get("x-opencode-session"), expectedSession);
  assert.ok(headers.get("x-opencode-session"));
  assert.ok(headers.get("user-agent")?.includes("qqbot"));
  assert.equal(headers.get("authorization"), "Bearer test-key");

  const high = captures[1]!;
  assert.equal(high.body.reasoning_effort, "high");
  assert.equal("thinking" in high.body, false);
});

/**
 * 多密钥轮换（所有 provider 通用，这里用 opencode-go 避免污染其它 provider 的测试状态）：
 * - k1 返回 429 → 自动换 k2 返回 200；
 * - 成功者 k2 被提升为最高优先级，下一次请求直接只用 k2（不再撞 k1）。
 * 顶部 env 若已设置则测试后恢复，未设置则 delete。
 */
test("多密钥：失败自动换下一个，成功者提升为最高优先级", async () => {
  const prevProvider = process.env.LLM_PROVIDER;
  const prevKey = process.env.OPENCODE_GO_API_KEY;
  const prevBaseUrl = process.env.OPENCODE_GO_BASE_URL;
  process.env.LLM_PROVIDER = "opencode-go";
  process.env.OPENCODE_GO_API_KEY = "k1, k2";
  process.env.OPENCODE_GO_BASE_URL = "https://opencode-go.test/v1";

  const auths: string[] = [];
  const bodies: Body[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const auth = new Headers(init.headers).get("authorization") ?? "";
    auths.push(auth);
    bodies.push(JSON.parse(String(init.body)) as Body);
    if (auth === "Bearer k1") {
      return new Response(JSON.stringify({ error: { message: "quota" } }), {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: "好" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    // 第 1 次：k1 失败（429）→ 自动换 k2 成功。
    const first = await chatWithTools([{ role: "user", content: "q" }]);
    assert.equal(first.text, "好");
    assert.deepEqual(auths, ["Bearer k1", "Bearer k2"]);
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0]!.model, "deepseek-v4.1-flash");

    // 第 2 次：k2 已提升为最高优先级，只发 1 次请求。
    const second = await chatWithTools([{ role: "user", content: "q" }]);
    assert.equal(second.text, "好");
    assert.equal(auths.length, 3);
    assert.equal(auths[2], "Bearer k2");
    assert.equal(bodies.length, 3);
  } finally {
    globalThis.fetch = original;
    if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
    else process.env.LLM_PROVIDER = prevProvider;
    if (prevKey === undefined) delete process.env.OPENCODE_GO_API_KEY;
    else process.env.OPENCODE_GO_API_KEY = prevKey;
    if (prevBaseUrl === undefined) delete process.env.OPENCODE_GO_BASE_URL;
    else process.env.OPENCODE_GO_BASE_URL = prevBaseUrl;
  }
});

/**
 * 多密钥全部失败：按配置顺序逐个尝试，抛最后一个错误（带上状态码）。
 * 密钥列表与上一测试不同，会重置优先级为配置顺序 x1 → x2。
 */
test("多密钥：全部失败时按配置顺序尝试并抛最后一个错误", async () => {
  const prevProvider = process.env.LLM_PROVIDER;
  const prevKey = process.env.OPENCODE_GO_API_KEY;
  const prevBaseUrl = process.env.OPENCODE_GO_BASE_URL;
  process.env.LLM_PROVIDER = "opencode-go";
  process.env.OPENCODE_GO_API_KEY = "x1, x2";
  process.env.OPENCODE_GO_BASE_URL = "https://opencode-go.test/v1";

  const auths: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    auths.push(new Headers(init.headers).get("authorization") ?? "");
    return new Response(JSON.stringify({ error: { message: "invalid" } }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    await assert.rejects(
      chatWithTools([{ role: "user", content: "q" }]),
      /LLM 请求失败 \(401\)/,
    );
    assert.deepEqual(auths, ["Bearer x1", "Bearer x2"]);
  } finally {
    globalThis.fetch = original;
    if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
    else process.env.LLM_PROVIDER = prevProvider;
    if (prevKey === undefined) delete process.env.OPENCODE_GO_API_KEY;
    else process.env.OPENCODE_GO_API_KEY = prevKey;
    if (prevBaseUrl === undefined) delete process.env.OPENCODE_GO_BASE_URL;
    else process.env.OPENCODE_GO_BASE_URL = prevBaseUrl;
  }
});
