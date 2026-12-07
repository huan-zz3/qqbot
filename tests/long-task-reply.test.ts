/**
 * long-task-reply.test.ts —— 长任务（生图/opencode/send_client）执行期间的固定回复。
 *
 * 覆盖 src/chat/runtime.ts 的 handle / withLongTask / sendLongTaskReply：
 * - 会话 longTasks>0 时，直接指向 bot 的消息（群 @/回复、私聊）立即收到固定文案；
 * - 固定文案：首段是引用触发消息的 reply 段，正文按模板替换 {name}/{qq}/{group}；
 * - 固定回复不写历史、成功后 markSent；模板留空则不发；
 * - 任务结束后 longTasks 归零，后续消息回到正常模型回复。
 *
 * 构造方式参考 tests/runtime.test.ts：先设 env 再动态 import，假 client 记录发送，
 * 假 fetch 区分导演请求（无 tools）与回复请求（有 tools），生图后端用 deferred 悬挂。
 *
 * 注意：node:test 的文件级用例串行执行，而每个 setup 都会替换 globalThis.fetch；
 * 因此 afterEach 会清空各 runtime 的待处理队列并等正在执行的批次收尾，避免上一用例的
 * 残留请求消费下一用例的模型输出队列。
 */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

// 缩短防抖/发送间隔/记忆延迟；config 在 import 时读 env，必须先设置。
process.env.BOT_NAME = "小猫";
process.env.BOT_GROUPS = "500";
process.env.BOT_PRIVATE_USERS = "42";
process.env.DEEPSEEK_API_KEY = "test-key";
process.env.GATE_DIRECT_DEBOUNCE_MS = "10";
process.env.GATE_GROUP_DEBOUNCE_MS = "30";
process.env.ONEBOT_SEND_INTERVAL_MS = "0";
process.env.LOG_LEVEL = "silent";
process.env.MEMORY_LEARN_DELAY_MS = "50";
process.env.LONG_TASK_REPLY_TEXT = "忙，{name}｜{qq}｜{group}";

const { ChatRuntime } = await import("../src/chat/runtime.js");
const { config } = await import("../src/config.js");
type Deps = ConstructorParameters<typeof ChatRuntime>[0];

const SELF = 100;
let nextId = 1000;

type Sender = { user_id: number; nickname?: string; card?: string };

function groupMessage(
  text: string,
  extra: Record<string, unknown>[] = [],
  groupId = 500,
  userId = 7,
  sender: Sender = { user_id: userId, nickname: "张三", card: "" },
) {
  return {
    post_type: "message" as const,
    message_type: "group" as const,
    message_id: nextId++,
    user_id: userId,
    group_id: groupId,
    self_id: SELF,
    time: Math.floor(Date.now() / 1000),
    message: [...extra, { type: "text", data: { text } }] as { type: string; data: Record<string, unknown> }[],
    sender,
  };
}

function privateMessage(text: string, userId = 42, sender: Sender = { user_id: userId, nickname: "张三", card: "" }) {
  return {
    ...groupMessage(text, [], 0, userId, sender),
    message_type: "private" as const,
    group_id: undefined,
  };
}

const atSelf = { type: "at", data: { qq: String(SELF) } };

// 一步模型输出：调用某个工具（generate_image 或 send_reply）。
type Step = { tool: "generate_image" | "send_reply"; args: Record<string, unknown> };
const genStep = (): Step => ({ tool: "generate_image", args: { prompt: "一只猫", style: "s1" } });
const replyStep = (text: string): Step => ({ tool: "send_reply", args: { text } });

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

// 记录本文件创建的所有 runtime，供 afterEach 收尾。
const live: InstanceType<typeof ChatRuntime>[] = [];

// 组装被测 ChatRuntime：记录发送与模型请求体，replies 队列按请求顺序出队。
function setup() {
  const sent: { target: unknown; message: { type: string; data: Record<string, unknown> }[] }[] = [];
  const bodies: {
    tools?: unknown;
    messages: { role: string; content: unknown; tool_calls?: unknown }[];
  }[] = [];
  const replies: Step[] = [];

  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    // 导演请求没有 tools：直接返回英文提示词。
    if (!body.tools) {
      return jsonResponse({ choices: [{ message: { content: "directed prompt" } }] });
    }
    bodies.push(body);
    const step = replies.shift() ?? replyStep("");
    return jsonResponse({
      choices: [
        {
          message: {
            content: "",
            tool_calls: [
              {
                id: `c-${step.tool}`,
                type: "function",
                function: { name: step.tool, arguments: JSON.stringify(step.args) },
              },
            ],
          },
        },
      ],
    });
  }) as typeof fetch;

  const client = {
    selfId: SELF,
    sendMessage: async (target: unknown, message: { type: string; data: Record<string, unknown> }[]) => {
      sent.push({ target, message });
      return nextId++;
    },
    sendForward: async () => nextId++,
    callAction: async () => ({ status: "ok" as const, retcode: 0, data: { group_name: "测试群" } }),
  } as unknown as Deps["client"];

  const runtime = new ChatRuntime({
    client,
    decider: async () => ({ should_reply: 0.9, addressed: 0.9 }),
    search: undefined,
    stickers: undefined,
    memory: undefined,
  });
  live.push(runtime);
  return { runtime, sent, bodies, replies };
}

// 注入生图后端替身：generate 悬挂到手动 resolve/reject，供测试在任务进行中发消息。
function installImageGen(runtime: InstanceType<typeof ChatRuntime>, mode: "defer" | "reject" = "defer") {
  let resolveStarted: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  let resolveGenerate: (value: { bytes: Buffer; mime: string }) => void = () => undefined;
  let rejectGenerate: (error: Error) => void = () => undefined;
  let ticket = 0;
  (runtime as unknown as { deps: { imageGen: unknown } }).deps.imageGen = {
    client: {
      reserve: () => ++ticket,
      ahead: () => 0,
      release: () => undefined,
      generate: () => {
        resolveStarted();
        if (mode === "reject") return Promise.reject(new Error("生图后端故障"));
        return new Promise<{ bytes: Buffer; mime: string }>((resolve, reject) => {
          resolveGenerate = resolve;
          rejectGenerate = reject;
        });
      },
    },
    styles: {
      names: () => ["s1"],
      list: () => [{ name: "s1", intro: "简介" }],
      read: () => "正文",
    },
  };
  return {
    started,
    resolve: (value: { bytes: Buffer; mime: string }) => resolveGenerate(value),
    reject: (error: Error) => rejectGenerate(error),
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("等待条件超时");
    await wait(10);
  }
}

// 从发送记录里找出「长任务固定回复」：首段是 reply 且指向指定消息。
function findFixed(
  sent: { target: unknown; message: { type: string; data: Record<string, unknown> }[] }[],
  messageId: number,
) {
  return sent.find(
    (item) => item.message[0]?.type === "reply" && item.message[0]?.data.id === String(messageId),
  );
}

function textOf(item: { message: { type: string; data: Record<string, unknown> }[] }): string | undefined {
  return item.message.find((seg) => seg.type === "text")?.data.text as string | undefined;
}

type SessionProbe = {
  timer?: NodeJS.Timeout;
  learnTimer?: NodeJS.Timeout;
  busy: boolean;
  pending: unknown[];
};

function sessionsOf(runtime: InstanceType<typeof ChatRuntime>): Map<string, SessionProbe> {
  return (runtime as unknown as { sessions: Map<string, SessionProbe> }).sessions;
}

// 清空待处理队列与定时器，并等正在执行的批次收尾；防止跨用例污染 globalThis.fetch 桩。
async function quiesce(runtime: InstanceType<typeof ChatRuntime>): Promise<void> {
  const sessions = sessionsOf(runtime);
  const clear = () => {
    for (const session of sessions.values()) {
      if (session.timer) {
        clearTimeout(session.timer);
        session.timer = undefined;
      }
      if (session.learnTimer) {
        clearTimeout(session.learnTimer);
        session.learnTimer = undefined;
      }
      session.pending.length = 0;
    }
  };
  clear();
  for (let i = 0; i < 300 && [...sessions.values()].some((session) => session.busy); i += 1) {
    await wait(10);
  }
  clear();
}

afterEach(async () => {
  for (const runtime of live.splice(0)) await quiesce(runtime);
});

// 1. 核心路径：生图挂起时 @ bot 立即收到固定回复（首段引用触发消息），
// 放行后该消息作为下一批被正式回答。
test("a direct message during a long task gets the fixed reply and is then answered normally", async () => {
  const h = setup();
  const gen = installImageGen(h.runtime);
  h.replies.push(genStep(), replyStep("画好了"), replyStep("正式回答"));

  const first = groupMessage("画只猫", [atSelf]);
  h.runtime.handle(first);
  await gen.started;

  const second = groupMessage("还在吗", [atSelf]);
  h.runtime.handle(second);
  await wait(50);

  const fixed = findFixed(h.sent, second.message_id);
  assert.ok(fixed, "长任务期间直接 @ bot 的消息应收到固定回复");
  assert.deepEqual(fixed!.target, { groupId: 500 });
  assert.deepEqual(fixed!.message, [
    { type: "reply", data: { id: String(second.message_id) } },
    { type: "text", data: { text: "忙，张三｜7｜500" } },
  ]);

  gen.resolve({ bytes: Buffer.from("IMG"), mime: "image/png" });
  await waitFor(() => h.sent.some((item) => textOf(item) === "正式回答"));

  // 悬挂期间那条消息进入 pending，放行后出现在正式回复的请求里。
  const answered = h.bodies.some((body) =>
    body.messages.some(
      (message) => message.role === "user" && typeof message.content === "string" && message.content.includes("还在吗"),
    ),
  );
  assert.equal(answered, true);
});

// 2. 私聊：长任务期间不带 @ 的普通私聊文本也立即收到固定回复（{group} 为空）。
test("a private message during a long task gets the fixed reply", async () => {
  const h = setup();
  const gen = installImageGen(h.runtime);
  h.replies.push(genStep(), replyStep("画好了"), replyStep("正式回答"));

  h.runtime.handle(privateMessage("画一张"));
  await gen.started;

  const second = privateMessage("在吗");
  h.runtime.handle(second);
  await wait(50);

  const fixed = findFixed(h.sent, second.message_id);
  assert.ok(fixed, "长任务期间私聊消息应收到固定回复");
  assert.deepEqual(fixed!.target, { userId: 42 });
  assert.equal(textOf(fixed!), "忙，张三｜42｜");

  gen.resolve({ bytes: Buffer.from("IMG"), mime: "image/png" });
  await waitFor(() => h.sent.some((item) => textOf(item) === "正式回答"));
});

// 3. 纯图 @：长任务期间同样立即回固定文案；渲染结果是「@小猫 [图片]」（非空），
// 所以该消息照常进入 pending，任务结束后作为下一批被正式回答。
test("a picture-only @ gets the fixed reply during a long task and is answered afterwards", async () => {
  const h = setup();
  const gen = installImageGen(h.runtime);
  h.replies.push(genStep(), replyStep("画好了"), replyStep("正式回答"));

  h.runtime.handle(groupMessage("画只猫", [atSelf]));
  await gen.started;

  const second = groupMessage("", [
    atSelf,
    { type: "image", data: { file: "a.png", url: "https://x/a.png", sub_type: 0 } },
  ]);
  h.runtime.handle(second);
  await wait(50);

  const fixed = findFixed(h.sent, second.message_id);
  assert.ok(fixed, "长任务期间纯图 @ 应收到固定回复");
  assert.deepEqual(fixed!.message, [
    { type: "reply", data: { id: String(second.message_id) } },
    { type: "text", data: { text: "忙，张三｜7｜500" } },
  ]);

  gen.resolve({ bytes: Buffer.from("IMG"), mime: "image/png" });
  await waitFor(() => h.sent.some((item) => textOf(item) === "正式回答"), 5000);

  // 该消息进入下一批并被正式回答：请求 transcript 里带渲染后的「[图片]」。
  const queued = h.bodies.some((body) =>
    body.messages.some((message) => typeof message.content === "string" && message.content.includes("[图片]")),
  );
  assert.equal(queued, true, "纯图 @ 应进入下一批 prompt 并被正式回答");
});

// 4. 非忙碌回归：没注入生图后端时普通 @ 消息不触发固定文案。
test("a normal @ message without a long task gets no fixed reply", async () => {
  const h = setup();
  h.replies.push(replyStep("正常回复"));

  h.runtime.handle(groupMessage("在吗", [atSelf]));
  await waitFor(() => h.sent.length > 0);
  await wait(50);

  assert.equal(h.sent.some((item) => textOf(item) === "忙，张三｜7｜500"), false);
  assert.equal(textOf(h.sent[0]!), "正常回复");
});

// 5. 计数释放：生图失败（工具内部转成失败文本）后 longTasks 归零，下一条消息走正常回复。
test("the long-task counter is released after a failed generation", async () => {
  const h = setup();
  installImageGen(h.runtime, "reject");
  h.replies.push(genStep(), replyStep("这次没画出来"), replyStep("正常回复"));

  h.runtime.handle(groupMessage("画一张", [atSelf]));
  await waitFor(() => h.sent.some((item) => textOf(item) === "这次没画出来"));

  const second = groupMessage("再问一次", [atSelf]);
  h.runtime.handle(second);
  await waitFor(() => h.sent.some((item) => textOf(item) === "正常回复"));

  assert.equal(findFixed(h.sent, second.message_id), undefined);
});

// 6. 模板：{name}/{qq}/{group} 替换；无 card/nickname 时 {name} 为空且不出现 QQ 号。
test("the fixed reply template replaces placeholders and never falls back to the QQ id for {name}", async () => {
  const h = setup();
  const gen = installImageGen(h.runtime);
  h.replies.push(genStep(), replyStep("画好了"), replyStep("正式回答"));

  const original = config.reply.longTaskReplyText;
  try {
    config.reply.longTaskReplyText = "姓名={name} 号码={qq} 群={group}";

    h.runtime.handle(groupMessage("画只猫", [atSelf]));
    await gen.started;

    const withName = groupMessage("在吗", [atSelf], 500, 7, {
      user_id: 7,
      nickname: "张三",
      card: "张小明",
    });
    h.runtime.handle(withName);
    await wait(50);
    const firstFixed = findFixed(h.sent, withName.message_id);
    assert.ok(firstFixed);
    assert.equal(textOf(firstFixed!), "姓名=张小明 号码=7 群=500");

    // 只有 user_id、没有昵称/群名片：{name} 为空，且不能回退成 QQ 号。
    config.reply.longTaskReplyText = "姓名={name}";
    const withoutName = groupMessage("还在吗", [atSelf], 500, 9, { user_id: 9 });
    h.runtime.handle(withoutName);
    await wait(50);
    const secondFixed = findFixed(h.sent, withoutName.message_id);
    assert.ok(secondFixed);
    assert.equal(textOf(secondFixed!), "姓名=");
    assert.equal(textOf(secondFixed)!.includes("9"), false);
  } finally {
    config.reply.longTaskReplyText = original;
    gen.resolve({ bytes: Buffer.from("IMG"), mime: "image/png" });
  }
});

// 7. 模板留空（LONG_TASK_REPLY_TEXT=""）时长任务期间不发固定回复。
test("an empty template suppresses the fixed reply", async () => {
  const h = setup();
  const gen = installImageGen(h.runtime);
  h.replies.push(genStep(), replyStep("画好了"));

  const original = config.reply.longTaskReplyText;
  try {
    config.reply.longTaskReplyText = "";
    h.runtime.handle(groupMessage("画只猫", [atSelf]));
    await gen.started;

    h.runtime.handle(groupMessage("在吗", [atSelf]));
    await wait(50);

    assert.equal(h.sent.length, 0, "模板留空时不应发送任何固定回复");
  } finally {
    config.reply.longTaskReplyText = original;
    gen.resolve({ bytes: Buffer.from("IMG"), mime: "image/png" });
  }
});
