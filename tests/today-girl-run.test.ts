/**
 * today-girl-run.test.ts —— 今日女友编排器（src/today-girl/today-girl.ts）测试。
 *
 * 全部走注入的假后端（不触网）与临时目录里的真 openArchive（不写仓库 data/）。
 * `handle()` 是同步返回、后台跑，所以断言前用 flush() 把微任务/定时任务跑空。
 *
 * 注意：config.ts 在 import 时固化 env，所有变量必须先设置再动态 import。
 * 上海时间换算：Date.parse("2026-11-30T02:00:00Z") = 上海 2026-11-30 10:00（配额时段内）；
 * 上海 02:00（时段外）对应 UTC 前一日 18:00。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";

process.env.TODAY_GIRL_ENABLED = "true";
process.env.TODAY_GIRL_GROUPS = "101,102,103,104,105,106,107,108,109,110,111,112,113,114";
process.env.TODAY_GIRL_QUOTA = "08:00-12:00:1";
// 编号组：#112 用 2 份配额，其余群走默认 1 份。
process.env.TODAY_GIRL_1_GROUPS = "112";
process.env.TODAY_GIRL_1_QUOTA = "08:00-12:00:2";
process.env.TODAY_GIRL_STYLES = "s1";
process.env.TODAY_GIRL_RECIPES = "photo";
process.env.TODAY_GIRL_TEXT = "{name}宝，今日份的女友，只此一日～";
process.env.GEN_ENABLED = "true";

const { TodayGirl } = await import("../src/today-girl/today-girl.js");
const { config } = await import("../src/config.js");
const { openArchive } = await import("../src/today-girl/archive.js");
type MessageEvent = import("../src/onebot/types.js").MessageEvent;
type Segment = import("../src/onebot/types.js").Segment;
type TodayGirlDeps = import("../src/today-girl/today-girl.js").TodayGirlDeps;

const NOW_IN_SLOT = Date.parse("2026-11-30T02:00:00Z"); // 上海 10:00
const NOW_OUT_SLOT = Date.parse("2026-11-29T18:00:00Z"); // 上海 02:00

const STYLE_TEXT = "画风正文：柔和光线，浅景深。";
const ZH = "一位身材纤细、黑发长直的东方女性。";
const TAGS = "1girl, solo, black hair";
const NEGATIVE = "lowres, bad anatomy";

/** 等后台 run 跑完：把已排队的微任务与 setImmediate 跑空（假后端全程同步）。 */
async function flush(rounds = 25): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
}

function makeDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "qqbot-today-girl-run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function event(overrides: Partial<MessageEvent> = {}): MessageEvent {
  return {
    post_type: "message",
    message_type: "group",
    message_id: 1,
    user_id: 10001,
    group_id: 101,
    self_id: 999,
    time: Math.floor(NOW_IN_SLOT / 1000),
    message: [],
    sender: { user_id: 10001, nickname: "小明", card: "群名片小明" },
    ...overrides,
  };
}

type Harness = {
  deps: TodayGirlDeps;
  sends: Array<{ groupId: number; segments: Segment[] }>;
  generator: TodayGirl;
  archive: ReturnType<typeof openArchive>;
  releaseCalls: number[];
  shadowCalls: Array<{
    target: { groupId: number } | { userId: number };
    payload: { bytes: Buffer; mime: string; note: string; prompt: string; style: string; messageId?: number };
  }>;
  setNow: (value: number) => void;
  setDirector: (fn: ((input: { styleText: string; userPrompt: string; tags?: string; negative?: string }) => Promise<string>) | undefined) => void;
};

/** 组装一套假 deps：真 archive（临时目录）、计数的发送、可编程的出图与导演。 */
function harness(
  t: TestContext,
  options: {
    now?: number;
    archiveDay?: string;
    quotaLimit?: number;
    reserveError?: Error;
    generateError?: Error;
    sendError?: Error;
    styleReadError?: Error;
  } = {},
): Harness {
  const archive = openArchive(makeDir(t), options.archiveDay ?? "2026-11-30");
  let currentNow = options.now ?? NOW_IN_SLOT;
  const sends: Harness["sends"] = [];
  const releaseCalls: number[] = [];
  const shadowCalls: Harness["shadowCalls"] = [];

  const deps: TodayGirlDeps = {
    client: {
      async sendMessage(target, segments) {
        if (options.sendError) throw options.sendError;
        sends.push({ groupId: target.groupId, segments });
        return 1;
      },
    },
    sink: {
      addShadowImage(target, payload) {
        shadowCalls.push({ target, payload });
      },
    },
    imageGen: {
      styles: {
        names: () => ["s1"],
        read(name) {
          if (options.styleReadError) throw options.styleReadError;
          return name === "s1" ? STYLE_TEXT : "";
        },
      },
      client: {
        reserve: () => {
          if (options.reserveError) throw options.reserveError;
          return 7;
        },
        release: (ticket) => {
          releaseCalls.push(ticket);
        },
        async generate() {
          if (options.generateError) throw options.generateError;
          return { bytes: Buffer.from("fake-png-bytes"), mime: "image/png" };
        },
      },
    },
    tags: {
      recipes: () => ["photo"],
      sample: (recipe, seed) => ({ recipe, seed, tags: TAGS, zh: ZH, negative: NEGATIVE }),
    },
    archive,
    director: async () => "final english prompt from director",
    random: () => 0,
    now: () => currentNow,
  };

  const generator = new TodayGirl(deps);
  return {
    deps,
    sends,
    generator,
    archive,
    releaseCalls,
    shadowCalls,
    setNow: (value) => {
      currentNow = value;
    },
    setDirector: (fn) => {
      deps.director = fn;
    },
  };
}

after(() => {
  // 避免其它测试文件共享进程时被残留 env 影响（本文件单独跑时无副作用）。
  for (const key of [
    "TODAY_GIRL_ENABLED",
    "TODAY_GIRL_GROUPS",
    "TODAY_GIRL_QUOTA",
    "TODAY_GIRL_1_GROUPS",
    "TODAY_GIRL_1_QUOTA",
    "TODAY_GIRL_STYLES",
    "TODAY_GIRL_RECIPES",
    "TODAY_GIRL_TEXT",
    "GEN_ENABLED",
  ]) {
    delete process.env[key];
  }
});

test("正常路径：引用/配文/图片三段，建档且 prompt 等于导演输出", async (t) => {
  const h = harness(t);
  h.generator.handle(event());
  await flush();

  assert.equal(h.sends.length, 1);
  const segments = h.sends[0]!.segments;
  assert.equal(segments.length, 3);
  assert.deepEqual(segments[0], { type: "reply", data: { id: "1" } });
  assert.equal(segments[1]!.type, "text");
  assert.equal(segments[1]!.data.text, "群名片小明宝，今日份的女友，只此一日～");
  assert.equal(segments[2]!.type, "image");
  assert.match(String(segments[2]!.data.file), /^base64:\/\//);

  assert.equal(h.archive.has(10001), true);
  assert.equal(h.archive.get(10001)!.prompt, "final english prompt from director");
  assert.equal(h.archive.get(10001)!.recipe, "photo");
  assert.equal(h.archive.get(10001)!.style, "s1");
});

test("缺昵称与群名片 → {name} 置空，仍发图并建档", async (t) => {
  const h = harness(t);
  h.generator.handle(event({ group_id: 114, user_id: 10002, sender: { user_id: 10002 } }));
  await flush();

  assert.equal(h.sends.length, 1);
  const segments = h.sends[0]!.segments;
  assert.equal(segments.length, 3);
  assert.deepEqual(segments[0], { type: "reply", data: { id: "1" } });
  assert.equal(segments[1]!.type, "text");
  assert.equal(segments[1]!.data.text, "宝，今日份的女友，只此一日～");
  assert.equal(segments[2]!.type, "image");
  assert.equal(h.archive.has(10002), true);
});

test("导演失败 → 回退中文直拼，仍出图建档", async (t) => {
  const h = harness(t);
  h.setDirector(async () => {
    throw new Error("导演炸了");
  });
  h.generator.handle(event({ group_id: 102 }));
  await flush();

  assert.equal(h.sends.length, 1);
  assert.equal(h.archive.has(10001), true);
  const prompt = h.archive.get(10001)!.prompt;
  assert.ok(prompt.includes("画面内容"), `实际 prompt：${prompt}`);
  assert.ok(prompt.includes(STYLE_TEXT), `实际 prompt：${prompt}`);
});

test("已建档 → 第二次 handle 不发消息", async (t) => {
  const h = harness(t);
  h.generator.handle(event({ group_id: 103 }));
  await flush();
  assert.equal(h.sends.length, 1);

  h.generator.handle(event({ group_id: 103 }));
  await flush();
  assert.equal(h.sends.length, 1);
  assert.equal(h.archive.count(), 1);
});

test("同人并发：同步连调两次只发一条", async (t) => {
  const h = harness(t);
  h.generator.handle(event({ group_id: 104 }));
  h.generator.handle(event({ group_id: 104 }));
  await flush();

  assert.equal(h.sends.length, 1);
  assert.equal(h.archive.count(), 1);
});

test("不在配额时段 → 不发不建档", async (t) => {
  const h = harness(t, { now: NOW_OUT_SLOT });
  h.generator.handle(event({ group_id: 105 }));
  await flush();

  assert.equal(h.sends.length, 0);
  assert.equal(h.archive.count(), 0);
});

test("配额耗尽：第二个人不发不建档", async (t) => {
  const h = harness(t);
  h.generator.handle(event({ group_id: 106, user_id: 10001 }));
  await flush();
  assert.equal(h.sends.length, 1);

  h.generator.handle(event({ group_id: 106, user_id: 10002 }));
  await flush();
  assert.equal(h.sends.length, 1);
  assert.equal(h.archive.has(10002), false);
});

test("生图队列满（reserve 抛错）→ 不发不建档，且不 release", async (t) => {
  const h = harness(t, { reserveError: new Error("队列满") });
  h.generator.handle(event({ group_id: 107 }));
  await flush();

  assert.equal(h.sends.length, 0);
  assert.equal(h.archive.count(), 0);
  assert.deepEqual(h.releaseCalls, []);
});

test("生图队列满（reserve 抛错）→ 不调用导演，不烧 LLM", async (t) => {
  const h = harness(t, { reserveError: new Error("队列满") });
  let directorCalls = 0;
  h.setDirector(async () => {
    directorCalls += 1;
    return "should-not-be-called";
  });
  h.generator.handle(event({ group_id: 107 }));
  await flush();

  assert.equal(directorCalls, 0);
  assert.equal(h.sends.length, 0);
});

test("生图失败 → 不发不建档，release 被调用一次", async (t) => {
  const h = harness(t, { generateError: new Error("上游 500") });
  h.generator.handle(event({ group_id: 108 }));
  await flush();

  assert.equal(h.sends.length, 0);
  assert.equal(h.archive.count(), 0);
  assert.deepEqual(h.releaseCalls, [7]);
});

test("发送失败 → 不抛到调用方，但已建档", async (t) => {
  const h = harness(t, { sendError: new Error("后端掉线") });
  assert.doesNotThrow(() => h.generator.handle(event({ group_id: 109 })));
  await flush();

  assert.equal(h.sends.length, 0);
  assert.equal(h.archive.has(10001), true);
});

test("describe 只返回本批有档案的人，并截断", (t) => {
  const h = harness(t);
  h.archive.record({
    qq: 1,
    name: "甲",
    groupId: 101,
    style: "s1",
    recipe: "photo",
    seed: 1,
    tags: TAGS,
    zh: "一二三四五六七八九十",
    prompt: "p",
    createdAt: NOW_IN_SLOT,
  });

  const lines = h.generator.describe(
    [
      { userId: 1, name: "甲", fromBot: false },
      { userId: 2, name: "乙", fromBot: false }, // 无档案，不出现
      { userId: 1, name: "甲重复", fromBot: false }, // 同人去重
    ],
    5,
  );
  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.includes("一二三四五…"), `实际：${lines[0]}`);
  assert.ok(!lines[0]!.includes("六七八"));
});

test("/停止（power.on=false）→ 不发", async (t) => {
  const h = harness(t);
  h.deps.power = { on: false };
  h.generator.handle(event({ group_id: 110 }));
  await flush();

  assert.equal(h.sends.length, 0);
  assert.equal(h.archive.count(), 0);
});

test("跨切日：昨日建档不拦人，次日同人仍触发（档案轮转到新日）", async (t) => {
  const h = harness(t, { archiveDay: "2026-11-30" });
  h.generator.handle(event({ group_id: 111 }));
  await flush();
  assert.equal(h.sends.length, 1);
  assert.equal(h.archive.day(), "2026-11-30");
  assert.equal(h.archive.has(10001), true);

  // 上海 2026-12-01 10:00：仍在配额时段内，日切已到次日。
  h.setNow(Date.parse("2026-12-01T02:00:00Z"));
  h.generator.handle(event({ group_id: 111 }));
  await flush();

  assert.equal(h.sends.length, 2);
  assert.equal(h.archive.day(), "2026-12-01", "应前进轮转到次日档案");
  assert.equal(h.archive.has(10001), true, "次日应重新建档，昨日记录已随轮转清空");
});

test("过期触发：算出的 day 早于当前档案日 → 丢弃，不消耗配额不出图", async (t) => {
  // 档案已是次日；now 却停在昨日（模拟 03:59 排队、04:00 后才执行）。
  const h = harness(t, { archiveDay: "2026-12-01", now: NOW_IN_SLOT });
  h.generator.handle(event({ group_id: 111 }));
  await flush();

  assert.equal(h.sends.length, 0);
  assert.equal(h.archive.day(), "2026-12-01", "不得倒退轮转");
  assert.equal(h.archive.count(), 0);
  const onDisk = JSON.parse(readFileSync(join(h.archive.dir, "2026-12-01.json"), "utf8")) as {
    quota: Record<string, Record<string, number>>;
  };
  assert.deepEqual(onDisk.quota, {}, "过期触发不应预扣配额");
});

test("配额不回滚：generate 抛错后该群该时段 used 已 +1 且保持", async (t) => {
  const h = harness(t, { generateError: new Error("上游 500") });
  h.generator.handle(event({ group_id: 102 }));
  await flush();

  const onDisk = JSON.parse(readFileSync(join(h.archive.dir, "2026-11-30.json"), "utf8")) as {
    quota: Record<string, Record<string, number>>;
  };
  assert.equal(onDisk.quota["102"]?.["480"], 1);
});

test("配额不回滚：reserve 抛错后该群该时段 used 已 +1 且保持", async (t) => {
  const h = harness(t, { reserveError: new Error("队列满") });
  h.generator.handle(event({ group_id: 103 }));
  await flush();

  const onDisk = JSON.parse(readFileSync(join(h.archive.dir, "2026-11-30.json"), "utf8")) as {
    quota: Record<string, Record<string, number>>;
  };
  assert.equal(onDisk.quota["103"]?.["480"], 1);
});

test("activeIn：生效群命中 true、群外 false、总开关关闭 false", (t) => {
  const h = harness(t);
  assert.equal(h.generator.activeIn(101), true);
  assert.equal(h.generator.activeIn(999), false);

  const previous = config.todayGirl.enabled;
  config.todayGirl.enabled = false;
  try {
    assert.equal(h.generator.activeIn(101), false);
  } finally {
    config.todayGirl.enabled = previous;
  }
});

test("发送成功 → 把影子图投进会话历史（带 messageId 与画像摘要）", async (t) => {
  const h = harness(t);
  h.generator.handle(event({ group_id: 101 }));
  await flush();

  assert.equal(h.sends.length, 1);
  assert.equal(h.shadowCalls.length, 1);
  const call = h.shadowCalls[0]!;
  assert.deepEqual(call.target, { groupId: 101 });
  assert.equal(call.payload.note, "群名片小明 的今日女友画像");
  assert.equal(call.payload.prompt, "final english prompt from director");
  assert.equal(call.payload.style, "s1");
  assert.equal(call.payload.messageId, 1);
  assert.equal(call.payload.bytes.toString(), "fake-png-bytes");
});

test("发送失败 → 不投影子图", async (t) => {
  const h = harness(t, { sendError: new Error("后端掉线") });
  h.generator.handle(event({ group_id: 109 }));
  await flush();

  assert.equal(h.sends.length, 0);
  assert.equal(h.shadowCalls.length, 0);
});

test("setSink 可后置接线：未接线时不投图", async (t) => {
  const h = harness(t);
  delete h.deps.sink;
  h.generator.handle(event({ group_id: 102 }));
  await flush();
  assert.equal(h.sends.length, 1);
  assert.equal(h.shadowCalls.length, 0);

  h.generator.setSink({ addShadowImage: (target, payload) => h.shadowCalls.push({ target, payload }) });
  h.generator.handle(event({ group_id: 103, user_id: 10002 }));
  await flush();
  assert.equal(h.shadowCalls.length, 1);
});

// —— 按群配额覆盖（TODAY_GIRL_<n>_GROUPS / _QUOTA）——

test("编号组覆盖：群 112 配额 2，两个不同的人各收到一条", async (t) => {
  const h = harness(t);
  h.generator.handle(event({ group_id: 112, user_id: 10001 }));
  await flush();
  assert.equal(h.sends.length, 1);

  h.generator.handle(event({ group_id: 112, user_id: 10002 }));
  await flush();
  assert.equal(h.sends.length, 2);
  assert.equal(h.archive.has(10001), true);
  assert.equal(h.archive.has(10002), true);
});

test("默认配额不受覆盖影响：群 113 仍是 1，第二个人不发", async (t) => {
  const h = harness(t);
  h.generator.handle(event({ group_id: 113, user_id: 10001 }));
  await flush();
  assert.equal(h.sends.length, 1);

  h.generator.handle(event({ group_id: 113, user_id: 10002 }));
  await flush();
  assert.equal(h.sends.length, 1);
  assert.equal(h.archive.has(10002), false);
});

test("编号组的群进入生效群", () => {
  assert.equal(config.todayGirl.effectiveGroups.has(112), true);
  assert.equal(config.todayGirl.effectiveGroups.has(113), true);
});
