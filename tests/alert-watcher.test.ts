/**
 * alert-watcher.test.ts —— AlertWatcher（src/alert/watch.js）的定时器/状态机回归测试。
 *
 * 与 alert.test.ts 分开：那里只测纯函数与 ntfyRequest，且 env 设置与本文件互不干扰。
 * 本文件用 node:test 的 mock.timers 把 setInterval/setTimeout/Date 一起接管，
 * 因此完全离线、同步推进时间（Date.now() 也随 tick 前进）。
 *
 * 注意：ALERT_* / LOG_LEVEL / ONEBOT_HEARTBEAT_TIMEOUT_MS 必须在动态 import 之前设置
 * （config.ts 在 import 时读取就定型，事后改 process.env 无效）。
 */
import assert from "node:assert/strict";
import { mock, test } from "node:test";

process.env.LOG_LEVEL = "warn";
process.env.ALERT_ENABLED = "true";
process.env.ALERT_NTFY_URL = "https://ntfy.example";
process.env.ALERT_NTFY_TOPIC = "s3cret-topic";
process.env.ONEBOT_HEARTBEAT_TIMEOUT_MS = "30000";
process.env.ALERT_REPEAT_MS = "1800000";

const { AlertWatcher } = await import("../src/alert/watch.js");

type Push = { title: string; message: string; priority: 5 | 3 };

const BASE = 1_800_000_000_000;

/** 推进 mock 时间并冲刷微任务（sink 的 then/catch 是 Promise 回调）。 */
async function advance(ms: number): Promise<void> {
  mock.timers.tick(ms);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

/** 收集 console.warn / console.error 原始参数，返回还原函数。 */
function captureConsole(): { warn: unknown[][]; error: unknown[][]; restore: () => void } {
  const warn: unknown[][] = [];
  const error: unknown[][] = [];
  const originalWarn = console.warn;
  const originalError = console.error;
  console.warn = (...args: unknown[]) => {
    warn.push(args);
  };
  console.error = (...args: unknown[]) => {
    error.push(args);
  };
  return {
    warn,
    error,
    restore: () => {
      console.warn = originalWarn;
      console.error = originalError;
    },
  };
}

test("启动即视为断开：超过静默期后推一条 down（priority 5）", async () => {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: BASE });
  const calls: Push[] = [];
  try {
    const watcher = new AlertWatcher(async (input) => {
      calls.push(input);
    });
    watcher.start();
    // interval = 7500ms（heartbeatTimeoutMs 30000 / 4），最早在 30000ms 到点。
    await advance(29_000);
    assert.equal(calls.length, 0);
    await advance(2_000);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.title, "NotRainMeow 离线");
    assert.equal(calls[0]!.priority, 5);
    watcher.dispose();
  } finally {
    mock.timers.reset();
  }
});

test("重复告警受 repeatMs 约束", async () => {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: BASE });
  const calls: Push[] = [];
  try {
    const watcher = new AlertWatcher(async (input) => {
      calls.push(input);
    });
    watcher.start();
    await advance(31_000); // 首条 down
    assert.equal(calls.length, 1);

    // 距上次告警还差 1ms 到 repeatMs：不重复。
    await advance(1_800_000 - 2_000);
    assert.equal(calls.length, 1);

    // 越过 repeatMs：再来一条 down。
    await advance(30_000);
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.title, "NotRainMeow 离线");
    assert.equal(calls[1]!.priority, 5);
    watcher.dispose();
  } finally {
    mock.timers.reset();
  }
});

test("告过警后恢复推一条 up（priority 3）", async () => {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: BASE });
  const calls: Push[] = [];
  try {
    const watcher = new AlertWatcher(async (input) => {
      calls.push(input);
    });
    watcher.start();
    await advance(31_000);
    assert.equal(calls.length, 1);

    watcher.connected();
    await advance(0);
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.title, "NotRainMeow 已恢复");
    assert.equal(calls[1]!.priority, 3);
    watcher.dispose();
  } finally {
    mock.timers.reset();
  }
});

test("抖动（未达阈值就恢复）不告警", async () => {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: BASE });
  const calls: Push[] = [];
  try {
    const watcher = new AlertWatcher(async (input) => {
      calls.push(input);
    });
    watcher.start();
    watcher.disconnected();
    await advance(1_000);
    watcher.connected();
    await advance(0);
    assert.equal(calls.length, 0);
    watcher.dispose();
  } finally {
    mock.timers.reset();
  }
});

// L2：notes/bot_status 是登录态权威信号——offline 置 down、online 恢复并推 up。
test("noteBotStatus(false/true) drives down and up", async () => {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: BASE });
  const calls: Push[] = [];
  try {
    const watcher = new AlertWatcher(async (input) => {
      calls.push(input);
    });
    watcher.start();
    watcher.connected(); // 从构造时的「未连上」恢复
    watcher.noteBotStatus(false);
    await advance(31_000);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.title, "NotRainMeow 离线");

    watcher.noteBotStatus(true);
    await advance(0);
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.title, "NotRainMeow 已恢复");
    watcher.dispose();
  } finally {
    mock.timers.reset();
  }
});

// heartbeat 只做 liveness：status.online=false 不能把状态置 down。
test("noteHeartbeat does not use status.online to go down", async () => {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: BASE });
  const calls: Push[] = [];
  try {
    const watcher = new AlertWatcher(async (input) => {
      calls.push(input);
    });
    watcher.start();
    watcher.connected();
    watcher.noteHeartbeat({ post_type: "meta_event", meta_event_type: "heartbeat", self_id: 1, status: { online: false } });
    await advance(31_000);
    assert.equal(calls.length, 0);
    watcher.dispose();
  } finally {
    mock.timers.reset();
  }
});

test("dispose 后静默：断开/恢复与时间推进都不再推送", async () => {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: BASE });
  const calls: Push[] = [];
  try {
    const watcher = new AlertWatcher(async (input) => {
      calls.push(input);
    });
    watcher.start();
    watcher.dispose();
    watcher.disconnected();
    await advance(120_000);
    watcher.connected();
    await advance(120_000);
    assert.equal(calls.length, 0);
  } finally {
    mock.timers.reset();
  }
});

test("连续推送失败升级为 error：第 3 次起走 error 且文本带「第 3 次连续」", async () => {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: BASE });
  const logs = captureConsole();
  try {
    const watcher = new AlertWatcher(async () => {
      throw new Error("boom");
    });
    watcher.start();
    await advance(31_000); // 第 1 次
    await advance(1_800_000); // 第 2 次
    await advance(1_800_000); // 第 3 次
    watcher.dispose();

    assert.equal(logs.warn.length, 2);
    assert.equal(logs.error.length, 1);
    const third = logs.error[0]!.join(" ");
    assert.match(third, /第 3 次连续/);
  } finally {
    logs.restore();
    mock.timers.reset();
  }
});

test("liveness warn-once：60s 无心跳警告一次，之后心跳（online 缺失）不再警告", async () => {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: BASE });
  const logs = captureConsole();
  try {
    const watcher = new AlertWatcher(async () => {});
    watcher.connected();
    await advance(60_001);
    assert.equal(logs.warn.length, 1);
    assert.match(logs.warn[0]!.join(" "), /未收到后端心跳/);

    // status.online 缺失：既不 up 也不 down，但 heartbeatSeen 置位。
    watcher.noteHeartbeat({ post_type: "meta_event", meta_event_type: "heartbeat", self_id: 1 });
    await advance(120_000);
    assert.equal(logs.warn.length, 1);
    watcher.dispose();
  } finally {
    logs.restore();
    mock.timers.reset();
  }
});

test("dispose 后到达的 bot_status 不再产生推送（shutdown 期间在途帧）", async () => {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: BASE });
  const calls: Push[] = [];
  try {
    const watcher = new AlertWatcher(async (input) => {
      calls.push(input);
    });
    watcher.start();
    // 先推进到真的告过警，让 downSince / lastAlertAt 都非空——否则 connected() 本来就不会推。
    await advance(31_000);
    assert.equal(calls.length, 1);

    watcher.dispose();
    // 模拟 shutdown 期间仍在途的 bot_status online：在已告警状态下会触发 up。
    watcher.noteBotStatus(true);
    await advance(0);
    assert.equal(calls.length, 1, "dispose 后不应再推送");
  } finally {
    mock.timers.reset();
  }
});

// 管理员 /警报 的手动测试推送：priority 固定 5（要真的弹窗）、带诊断信息，且绝不含 topic。
test("test() 推一条 priority 5 的诊断消息，不带 topic", async () => {
  const calls: Push[] = [];
  const watcher = new AlertWatcher(async (input) => {
    calls.push(input);
  });
  await watcher.test();
  assert.equal(calls.length, 1);
  const push = calls[0]!;
  assert.equal(push.title, "NotRainMeow 告警测试");
  assert.equal(push.priority, 5);
  assert.match(push.message, /手动触发（管理员 \/警报）/);
  assert.match(push.message, /服务器：ntfy\.example/);
  assert.match(push.message, /静默期：30000ms/);
  assert.match(push.message, /重复间隔：1800000ms/);
  // topic 即密码：绝不进推送正文。
  assert.doesNotMatch(push.message, /s3cret-topic/);
  watcher.dispose();
});

// test() 的失败必须抛给调用方（与 push() 的后台吞错不同）。
test("test() 把推送失败抛给调用方", async () => {
  const watcher = new AlertWatcher(async () => {
    throw new Error("boom");
  });
  await assert.rejects(() => watcher.test(), /boom/);
  watcher.dispose();
});
