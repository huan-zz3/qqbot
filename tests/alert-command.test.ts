/**
 * alert-command.test.ts —— 管理员私聊指令 `/警报`（src/chat/runtime.ts 的 alertTest +
 * src/alert/watch.ts 的 AlertWatcher.test）回归测试。
 *
 * 与 runtime.test.ts 分开：那边不设 BOT_ADMIN_USERS，且 admin 分支会改变消息走向；
 * 本文件自带完整 env 与最小桩，只覆盖这一条指令，互不干扰已有用例的假设。
 *
 * 覆盖：alert 存在且成功 → 调用一次并回复成功文案；alert 为 undefined（ALERT_ENABLED=false）
 * → 不推送并如实说明；推送抛错 → 回复错误信息且不崩溃；非管理员不触发；/停止 状态下仍可用。
 *
 * 注意：config.ts 在 import 时读取 process.env，必须先设环境变量再动态 import。
 */
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// 管理员为 42；私聊白名单也只有 42（非管理员 7 的消息会被丢弃，不会误触发指令）。
process.env.BOT_NAME = "小猫";
process.env.BOT_GROUPS = "500";
process.env.BOT_PRIVATE_USERS = "42";
process.env.BOT_ADMIN_USERS = "42";
process.env.DEEPSEEK_API_KEY = "test-key";
process.env.GATE_GROUP_DEBOUNCE_MS = "10";
process.env.GATE_DIRECT_DEBOUNCE_MS = "10";
process.env.ONEBOT_SEND_INTERVAL_MS = "0";
process.env.LOG_LEVEL = "silent";

const { ChatRuntime } = await import("../src/chat/runtime.js");
const { PowerSwitch } = await import("../src/chat/power.js");
type Deps = ConstructorParameters<typeof ChatRuntime>[0];

let nextId = 1;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// 私聊消息（无 group_id）；发送者由 userId 决定。
const privateMessage = (userId: number, text: string) => ({
  post_type: "message" as const,
  message_type: "private" as const,
  message_id: nextId++,
  user_id: userId,
  group_id: undefined,
  self_id: 100,
  time: Math.floor(Date.now() / 1000),
  message: [{ type: "text", data: { text } }],
  sender: { user_id: userId, nickname: "管理员" },
});

// 最小 setup：client 记录发送；decider 计数（指令路径不应走到它）。
function setup(alert?: { test: () => Promise<void> }) {
  const sent: { target: unknown; text: unknown }[] = [];
  let judged = 0;
  const client = {
    selfId: 100,
    sendMessage: async (target: unknown, message: { data: { text?: string } }[]) => {
      sent.push({ target, text: message[0]!.data.text });
      return nextId++;
    },
    sendForward: async () => nextId++,
    callAction: async () => ({ status: "ok" as const, retcode: 0, data: {} }),
  } as unknown as Deps["client"];
  const decider = async () => {
    judged += 1;
    return { should_reply: 0.9 };
  };
  const runtime = new ChatRuntime({
    client,
    decider,
    search: undefined,
    stickers: undefined,
    memory: undefined,
    alert,
  });
  return { runtime, sent, judged: () => judged };
}

test("admin /警报 sends one test push and replies success", async () => {
  let calls = 0;
  const { runtime, sent, judged } = setup({
    test: async () => {
      calls += 1;
    },
  });
  runtime.handle(privateMessage(42, "/警报"));
  await wait(50);
  assert.equal(calls, 1);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0]!.target, { userId: 42 });
  assert.equal(String(sent[0]!.text), "已发送测试推送，检查手机是否收到（这条不会影响离线告警状态）");
  // 指令不进入聊天流程。
  assert.equal(judged(), 0);
});

test("/警报 without alert component reports ALERT_ENABLED=false and pushes nothing", async () => {
  const { runtime, sent } = setup(undefined);
  runtime.handle(privateMessage(42, "/警报"));
  await wait(50);
  assert.equal(sent.length, 1);
  assert.equal(String(sent[0]!.text), "离线告警未启用（ALERT_ENABLED=false），无法测试");
});

test("/警报 reports the push error and does not crash", async () => {
  const { runtime, sent } = setup({
    test: async () => {
      throw new Error("ntfy 返回 403 forbidden");
    },
  });
  runtime.handle(privateMessage(42, "/警报"));
  await wait(50);
  assert.equal(sent.length, 1);
  assert.equal(String(sent[0]!.text), "测试推送失败：ntfy 返回 403 forbidden");
});

test("non-admin /警报 does not trigger a push", async () => {
  let calls = 0;
  const { runtime, sent, judged } = setup({
    test: async () => {
      calls += 1;
    },
  });
  runtime.handle(privateMessage(7, "/警报"));
  await wait(50);
  assert.equal(calls, 0);
  // 7 不在私聊白名单，消息被丢弃：既没有指令回复，也不进入聊天流程。
  assert.equal(sent.length, 0);
  assert.equal(judged(), 0);
});

test("/警报 still works while the bot is stopped", async () => {
  const file = join(await mkdtemp(join(tmpdir(), "qqbot-alert-cmd-")), "state.json");
  const power = new PowerSwitch(file);
  await power.load();
  await power.set(false);
  let calls = 0;
  const sent: { target: unknown; text: unknown }[] = [];
  const client = {
    selfId: 100,
    sendMessage: async (target: unknown, message: { data: { text?: string } }[]) => {
      sent.push({ target, text: message[0]!.data.text });
      return nextId++;
    },
    sendForward: async () => nextId++,
    callAction: async () => ({ status: "ok" as const, retcode: 0, data: {} }),
  } as unknown as Deps["client"];
  const runtime = new ChatRuntime({
    client,
    decider: async () => ({ should_reply: 0.9 }),
    search: undefined,
    stickers: undefined,
    memory: undefined,
    power,
    alert: {
      test: async () => {
        calls += 1;
      },
    },
  });
  assert.equal(power.on, false);
  runtime.handle(privateMessage(42, "/警报"));
  await wait(50);
  assert.equal(calls, 1);
  assert.match(String(sent[0]!.text), /已发送测试推送/);
});
