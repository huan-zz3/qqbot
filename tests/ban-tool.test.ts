/**
 * ban-tool.test.ts —— 回复模型封禁工具（src/chat/ban-tool.ts）测试。
 *
 * 只测纯逻辑：记录解析、重名/数字优先、通知排版与长度上限、工具 handler 的 done 语义。
 * apply / notify 全部 fake，不读写真实 .env（NODE_TEST_CONTEXT 下 config 不加载本地 .env）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

process.env.NODE_TEST_CONTEXT = "1";
process.env.LOG_LEVEL = "silent";
process.env.IMAGES_ENABLED = "false";
process.env.STICKERS_ENABLED = "false";

const { resolveBanTarget, formatBanNotice, banUserTool } = await import("../src/chat/ban-tool.js");
type ChatRecord = import("../src/chat/history.js").ChatRecord;
type BanOutcome = import("../src/chat/bans.js").BanOutcome;

/** 构造一条聊天记录（默认非 bot、非 shadow）。 */
function record(userId: number, name: string, text = "你好", time = 1_700_000_000_000): ChatRecord {
  return {
    userId,
    name,
    text,
    time,
    fromBot: false,
    atBot: false,
    replyToBot: false,
    mentionsBot: false,
  };
}

/** 成功封禁的 outcome。 */
function bannedOutcome(): BanOutcome {
  return { ok: true, action: "banned", ids: [], temps: [] };
}

test("resolveBanTarget 精确名唯一命中", () => {
  const records = [record(111, "张三"), record(222, "李四")];
  assert.deepEqual(resolveBanTarget(records, "张三"), { ok: true, target: { id: 111, name: "张三" } });
});

test("resolveBanTarget 纯数字命中 userId", () => {
  const records = [record(111, "张三"), record(222, "李四")];
  assert.deepEqual(resolveBanTarget(records, "222"), { ok: true, target: { id: 222, name: "李四" } });
});

test("resolveBanTarget 重名要求改用 QQ 号并列出候选", () => {
  const records = [record(222, "小明"), record(111, "小明")];
  const result = resolveBanTarget(records, "小明");
  assert.equal(result.ok, false);
  const reason = result.ok ? "" : result.reason;
  assert.match(reason, /对应多个 QQ/);
  assert.match(reason, /小明\(111\)、小明\(222\)/);
});

test("resolveBanTarget 0 命中（含纯数字无匹配）", () => {
  const records = [record(111, "张三")];
  for (const raw of ["王五", "999999"]) {
    const result = resolveBanTarget(records, raw);
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.reason, /没有在当前聊天记录里找到/);
  }
});

test("resolveBanTarget 首尾空格与全角空格 trim 后命中", () => {
  const records = [record(111, "张三")];
  assert.deepEqual(resolveBanTarget(records, "  张三  "), { ok: true, target: { id: 111, name: "张三" } });
  assert.deepEqual(resolveBanTarget(records, "\u3000张三\u3000"), { ok: true, target: { id: 111, name: "张三" } });
});

test("resolveBanTarget 纯数字优先按 userId 而非同名", () => {
  // 有人名字恰好是 "100"，但另一个人 QQ 就是 100：必须按 QQ 命中后者。
  const records = [record(999, "100"), record(100, "张三")];
  assert.deepEqual(resolveBanTarget(records, "100"), { ok: true, target: { id: 100, name: "张三" } });
});

test("resolveBanTarget 排除 fromBot / shadow / 某人", () => {
  const bot = { ...record(1, "机器人"), fromBot: true };
  const shadow = { ...record(2, "影子"), fromBot: true, shadow: true as const };
  const mention = { ...record(333, "群友"), mentions: [444], mentionNames: ["某人"] };
  const records = [bot, shadow, mention];
  for (const raw of ["机器人", "影子", "某人"]) {
    assert.equal(resolveBanTarget(records, raw).ok, false);
  }
});

test("resolveBanTarget 通过 mentionNames 唯一命中", () => {
  const mention = { ...record(333, "群友", ""), mentions: [444], mentionNames: ["王五"] };
  assert.deepEqual(resolveBanTarget([mention], "王五"), { ok: true, target: { id: 444, name: "王五" } });
});

test("resolveBanTarget 纯数字命中 mention-only 的 id", () => {
  const mention = { ...record(333, "群友", ""), mentions: [444], mentionNames: ["王五"] };
  assert.deepEqual(resolveBanTarget([mention], "444"), { ok: true, target: { id: 444, name: "王五" } });
});

test("resolveBanTarget mentions 与 mentionNames 长度不齐时按较短配对", () => {
  // mentions 多出一项：666 没有名字配对，不能按名字命中，也不能按数字命中。
  const moreMentions = { ...record(333, "群友"), mentions: [444, 555, 666], mentionNames: ["王五", "赵六"] };
  assert.deepEqual(resolveBanTarget([moreMentions], "王五"), { ok: true, target: { id: 444, name: "王五" } });
  assert.deepEqual(resolveBanTarget([moreMentions], "赵六"), { ok: true, target: { id: 555, name: "赵六" } });
  assert.equal(resolveBanTarget([moreMentions], "666").ok, false);
  assert.equal(resolveBanTarget([moreMentions], "555").ok, true);

  // mentionNames 多出一项：孙八没有 id 配对，不是候选。
  const moreNames = { ...record(333, "群友"), mentions: [777], mentionNames: ["钱七", "孙八"] };
  assert.equal(resolveBanTarget([moreNames], "孙八").ok, false);
  assert.deepEqual(resolveBanTarget([moreNames], "钱七"), { ok: true, target: { id: 777, name: "钱七" } });
});

test("handler apply 失败：原样返回 reason、不通知、done 未置位", async () => {
  const records = [record(111, "张三"), record(222, "李四")];
  const notified: string[] = [];
  const applied: number[] = [];
  let fail = true;
  const tool = banUserTool({
    records,
    groupId: 900,
    groupLabel: "测试群",
    notifyContext: 3,
    apply: (id) => {
      applied.push(id);
      if (fail) return { ok: false, reason: "不能封禁管理员" };
      return bannedOutcome();
    },
    notify: (text) => notified.push(text),
  });

  const first = await tool.handler({ user: "张三", reason: "刷屏" });
  assert.equal(first, "封禁失败：不能封禁管理员");
  assert.deepEqual(applied, [111]);
  assert.equal(notified.length, 0);

  // done 未置位：换个人可以重试。
  fail = false;
  const second = await tool.handler({ user: "李四", reason: "刷屏" });
  assert.match(second, /已永久封禁 李四（222）/);
  assert.deepEqual(applied, [111, 222]);
});

test("handler unchanged：不通知、done 置位、二次调用不再 apply", async () => {
  const records = [record(111, "张三")];
  let appliedCount = 0;
  const notified: string[] = [];
  const tool = banUserTool({
    records,
    groupId: 900,
    groupLabel: "测试群",
    notifyContext: 3,
    apply: () => {
      appliedCount++;
      return { ok: true, action: "unchanged", ids: [], temps: [] };
    },
    notify: (text) => notified.push(text),
  });

  const first = await tool.handler({ user: "张三", reason: "刷屏" });
  assert.match(first, /已在永久封禁名单中/);
  assert.equal(notified.length, 0);

  const second = await tool.handler({ user: "张三", reason: "刷屏" });
  assert.match(second, /本轮已封禁过/);
  assert.equal(appliedCount, 1);
});

test("handler banned：done 置位后二次调用不再 apply", async () => {
  const records = [record(111, "张三"), record(222, "李四")];
  const applied: number[] = [];
  const notified: string[] = [];
  const tool = banUserTool({
    records,
    groupId: 900,
    groupLabel: "测试群",
    notifyContext: 3,
    apply: (id) => {
      applied.push(id);
      return bannedOutcome();
    },
    notify: (text) => notified.push(text),
  });

  const first = await tool.handler({ user: "张三", reason: "刷屏" });
  assert.match(first, /已永久封禁 张三（111）/);
  assert.equal(notified.length, 1);

  const second = await tool.handler({ user: "李四", reason: "刷屏" });
  assert.match(second, /本轮已封禁过/);
  assert.deepEqual(applied, [111]);
  assert.equal(notified.length, 1);
});

test("handler 失败 reason 里的 .env 绝对路径被归一", async () => {
  const records = [record(111, "张三")];
  const tool = banUserTool({
    records,
    groupId: 900,
    groupLabel: "测试群",
    notifyContext: 0,
    apply: () => ({ ok: false, reason: "读取 /home/x/qqbot/.env 失败（EACCES）" }),
    notify: () => {},
  });
  const reply = await tool.handler({ user: "张三", reason: "刷屏" });
  assert.equal(reply, "封禁失败：读取 .env 失败（EACCES）");
});

test("handler banned：通知一次，正文含群名/群号/目标/理由/触发消息，错误追加", async () => {
  const trigger = { ...record(111, "张三", "连续刷屏", 1_700_000_100_000), messageId: 7 };
  const records = [trigger, record(222, "李四", "别刷了", 1_700_000_110_000)];
  const notified: string[] = [];
  const tool = banUserTool({
    records,
    trigger,
    groupId: 900,
    groupLabel: "测试群",
    notifyContext: 5,
    apply: () => ({
      ok: true,
      action: "banned",
      ids: [111],
      temps: [],
      tempError: "磁盘只读",
      reloadError: "其它键配错",
    }),
    notify: (text) => notified.push(text),
  });

  const reply = await tool.handler({ user: "张三", reason: "连续刷屏" });
  assert.equal(notified.length, 1);
  const notice = notified[0]!;
  assert.match(notice, /【封禁】测试群（900）/);
  assert.match(notice, /目标：张三（111）/);
  assert.match(notice, /理由：连续刷屏/);
  assert.match(notice, /触发消息：/);
  assert.match(notice, /连续刷屏/);
  assert.match(notice, /最近上下文：/);
  // 触发消息本身不能出现在上下文里（只有一条别的记录）。
  assert.equal(notice.split("连续刷屏").length - 1, 2); // 理由 + 触发消息各一次
  assert.match(reply, /已永久封禁 张三（111）/);
  assert.match(reply, /临时封禁记录未能同步（磁盘只读）/);
  assert.match(reply, /其余配置未能重载（其它键配错），但封禁已生效/);
});

test("formatBanNotice 总长不超过 2000", () => {
  const records = Array.from({ length: 60 }, (_, i) =>
    record(1000 + i, `群友${i}`, "哈".repeat(500), 1_700_000_000_000 + i),
  );
  const notice = formatBanNotice({
    now: 1_700_000_000_000,
    groupId: 900,
    groupLabel: "测试群",
    target: { id: 1000, name: "群友0" },
    reason: "长理由".repeat(100),
    trigger: records[0]!,
    context: records,
  });
  assert.ok(notice.length <= 2000, `通知长度 ${notice.length}`);
  const contextPart = notice.split("最近上下文：\n")[1];
  if (contextPart) {
    for (const line of contextPart.split("\n")) {
      assert.ok(line.endsWith("…"), `上下文行未被完整保留：${line.slice(-20)}`);
    }
  }
});

test("notifyContext=0 不附最近上下文", async () => {
  const records = [record(111, "张三"), record(222, "李四")];
  const notified: string[] = [];
  const tool = banUserTool({
    records,
    groupId: 900,
    groupLabel: "测试群",
    notifyContext: 0,
    apply: () => bannedOutcome(),
    notify: (text) => notified.push(text),
  });
  await tool.handler({ user: "张三", reason: "刷屏" });
  assert.equal(notified.length, 1);
  assert.doesNotMatch(notified[0]!, /最近上下文/);
});

test("formatBanNotice 理由多行压成单行", () => {
  const notice = formatBanNotice({
    now: 1_700_000_000_000,
    groupId: 900,
    groupLabel: "测试群",
    target: { id: 111, name: "张三" },
    reason: "第一行\n第二行   第三行",
    context: [],
  });
  assert.match(notice, /理由：第一行 第二行 第三行/);
});
