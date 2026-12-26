/**
 * schedule.test.ts —— 定时群发（src/schedule/scheduler.ts 的 ScheduledMessenger）单元测试。
 *
 * 覆盖：
 * - config.schedule.jobs 扫描：编号升序（跳号）、groups 解析为 Set、空 TEXT 原样保留；
 * - fire(task) 逐群发送；单群失败不影响其余群；
 * - 重叠守卫：同 index 上一次仍在发送时跳过，不同 index 不阻塞；
 * - power.on=false 不发送；
 * - cron 非法构造抛错且点名 SCHEDULE_<n>_CRON；合法构造成功、dispose() 可调。
 *
 * 注意：logger 经 config 读取 LOG_LEVEL，需先设 env 再动态 import。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

process.env.LOG_LEVEL = "silent";
// 必须在 import config 前设置，供 jobs 扫描验证（1 与 3，跳号；3 的 TEXT 留空验证保留）。
process.env.SCHEDULE_1_CRON = "0 8 * * *";
process.env.SCHEDULE_1_GROUPS = "111,222";
process.env.SCHEDULE_1_TEXT = "早上好";
process.env.SCHEDULE_3_CRON = "0 20 * * *";
process.env.SCHEDULE_3_GROUPS = "333";

const { config } = await import("../src/config.js");
const { ScheduledMessenger } = await import("../src/schedule/scheduler.js");
type Deps = ConstructorParameters<typeof ScheduledMessenger>[0];
type Task = Deps["tasks"][number];

// 消息段形态（OneBot 发送参数）。
type SendSegment = { type: string; data: Record<string, unknown> };

// 假 client：记录每次发送的文本；failGroups 里的群抛错，模拟单群失败。
const makeClient = (failGroups: number[] = []) => {
  const sent: { groupId: number; text: string }[] = [];
  const client = {
    sendMessage: async (target: { groupId: number }, message: SendSegment[]) => {
      if (failGroups.includes(target.groupId)) throw new Error("boom");
      // 纯文本任务仍是单个 text 段；按段拼接文本以兼容 at 段（at 不含文本）。
      const text = message
        .filter((seg) => seg.type === "text")
        .map((seg) => String(seg.data.text ?? ""))
        .join("");
      sent.push({ groupId: target.groupId, text });
      return 1;
    },
  } as unknown as Deps["client"];
  return { client, sent };
};

// 假 power：只用到 on。
const fakePower = (on: boolean) => ({ on });

const task = (overrides: Partial<Task> = {}): Task => ({
  index: 1,
  cron: "0 0 * * *",
  groups: [111, 222],
  text: "早上好",
  ...overrides,
});

test("config.schedule.jobs scans numbered keys in ascending order and keeps empty text", () => {
  assert.deepEqual(
    config.schedule.jobs.map((job) => job.index),
    [1, 3],
  );
  const first = config.schedule.jobs[0]!;
  assert.equal(first.cron, "0 8 * * *");
  assert.deepEqual(first.groups, new Set([111, 222]));
  assert.equal(first.text, "早上好");
  const third = config.schedule.jobs[1]!;
  assert.equal(third.cron, "0 20 * * *");
  assert.deepEqual(third.groups, new Set([333]));
  assert.equal(third.text, "");
});

test("fire sends the fixed text to every configured group", async () => {
  const { client, sent } = makeClient();
  const messenger = new ScheduledMessenger({ client, power: fakePower(true), tasks: [task()] });
  await messenger.fire(task());
  assert.deepEqual(sent, [
    { groupId: 111, text: "早上好" },
    { groupId: 222, text: "早上好" },
  ]);
  messenger.dispose();
});

test("@QQ and @<QQ> in the fixed text become a real at segment sent to every group", async () => {
  const cases: { text: string; qq: string; rest: string }[] = [
    { text: "@123456789 早上好！", qq: "123456789", rest: " 早上好！" },
    { text: "@<2805033624> hello!", qq: "2805033624", rest: " hello!" },
  ];
  for (const { text, qq, rest } of cases) {
    const sends: { groupId: number; segments: SendSegment[] }[] = [];
    const client = {
      sendMessage: async (target: { groupId: number }, message: SendSegment[]) => {
        sends.push({ groupId: target.groupId, segments: message });
        return 1;
      },
    } as unknown as Deps["client"];
    const t = task({ text });
    const messenger = new ScheduledMessenger({ client, power: fakePower(true), tasks: [t] });
    await messenger.fire(t);
    assert.deepEqual(
      sends.map((s) => s.groupId),
      [111, 222],
    );
    for (const s of sends) {
      assert.deepEqual(s.segments, [
        { type: "at", data: { qq } },
        { type: "text", data: { text: rest } },
      ]);
    }
    messenger.dispose();
  }
});

test("a failing group does not stop the remaining groups", async () => {
  const { client, sent } = makeClient([111]);
  const messenger = new ScheduledMessenger({ client, power: fakePower(true), tasks: [task()] });
  await messenger.fire(task());
  assert.deepEqual(sent, [{ groupId: 222, text: "早上好" }]);
  messenger.dispose();
});

test("same-index overlap is skipped while a different index is not blocked", async () => {
  const sent: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const client = {
    sendMessage: async (target: { groupId: number }) => {
      sent.push(target.groupId);
      await gate;
      return 1;
    },
  } as unknown as Deps["client"];
  const t1 = task({ index: 1, groups: [111] });
  const t2 = task({ index: 2, groups: [222] });
  const messenger = new ScheduledMessenger({ client, power: fakePower(true), tasks: [t1, t2] });

  const first = messenger.fire(t1);
  await messenger.fire(t1); // 同编号重叠：应被跳过
  const other = messenger.fire(t2); // 不同编号：不受阻塞（也在等 gate）
  release();
  await Promise.all([first, other]);

  assert.equal(sent.filter((id) => id === 111).length, 1);
  assert.equal(sent.filter((id) => id === 222).length, 1);

  // 上一次结束后守卫已释放，可再次发送（gate 已 resolved，立即通过）。
  await messenger.fire(t1);
  assert.equal(sent.filter((id) => id === 111).length, 2);
  assert.equal(sent.filter((id) => id === 222).length, 1);
  messenger.dispose();
});

test("fire skips sending when the power switch is off", async () => {
  const { client, sent } = makeClient();
  const messenger = new ScheduledMessenger({ client, power: fakePower(false), tasks: [task()] });
  await messenger.fire(task());
  assert.equal(sent.length, 0);
  messenger.dispose();
});

test("an invalid cron expression throws with the offending key", () => {
  const { client } = makeClient();
  assert.throws(
    () => new ScheduledMessenger({ client, power: fakePower(true), tasks: [task({ index: 3, cron: "not a cron" })] }),
    /SCHEDULE_3_CRON/,
  );
});

test("a valid cron constructs and can be disposed", () => {
  const { client } = makeClient();
  const messenger = new ScheduledMessenger({ client, power: fakePower(true), tasks: [task()] });
  messenger.dispose();
});
