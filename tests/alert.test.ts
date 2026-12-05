/**
 * alert.test.ts —— 离线告警（src/alert/watch.js 与 src/alert/ntfy.js）测试。
 *
 * 覆盖：
 * - 状态机 noteDown 幂等、noteTick 的首次/重复/repeatMs=0 行为、noteUp 的三种情形；
 * - 三个函数都不修改入参；
 * - formatDuration 的秒档与分秒档、负数按 0；
 * - ntfyRequest 的 URL 拼装 / topic 编码 / 请求头（X-Title 等）与鉴权头。
 *
 * 注意：ALERT_* env 必须在动态 import 之前设置（config.ts 在 import 时读取）。
 * 本文件不发任何真实网络请求。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

process.env.ALERT_ENABLED = "true";
process.env.ALERT_NTFY_URL = "https://ntfy.example";
process.env.ALERT_NTFY_TOPIC = "secret-topic";
process.env.ALERT_REPEAT_MS = "1800000";
process.env.ALERT_TIMEOUT_MS = "10000";

const { noteDown, noteTick, noteUp, formatDuration } = await import("../src/alert/watch.js");
const { ntfyRequest } = await import("../src/alert/ntfy.js");
type AlertState = import("../src/alert/watch.js").AlertState;

const T = 1_800_000_000_000;
const policy = { offlineAfterMs: 30000, repeatMs: 600000 };

// 首次断开：downSince 置为当前时刻，lastAlertAt 保持 null。
test("noteDown 首次记录起点", () => {
  const next = noteDown({ downSince: null, lastAlertAt: null }, T);
  assert.deepEqual(next, { downSince: T, lastAlertAt: null });
});

// 重连间隙反复断开：downSince 不重置（否则抖动会一直推后告警），lastAlertAt 不动。
test("noteDown 幂等：再次断开不重置起点", () => {
  const state: AlertState = { downSince: T, lastAlertAt: T + 1000 };
  const next = noteDown(state, T + 50000);
  assert.deepEqual(next, { downSince: T, lastAlertAt: T + 1000 });
});

// 未达静默期：不告警、状态不变。
test("noteTick 未达阈值不告警", () => {
  const state: AlertState = { downSince: T, lastAlertAt: null };
  const { state: next, alert } = noteTick(state, T + 29999, policy);
  assert.equal(alert, null);
  assert.deepEqual(next, state);
});

// 未断开时 tick 无动作。
test("noteTick 未断开时无动作", () => {
  const state: AlertState = { downSince: null, lastAlertAt: null };
  const { state: next, alert } = noteTick(state, T + 999999, policy);
  assert.equal(alert, null);
  assert.deepEqual(next, state);
});

// 达阈值首次告警：返回 down 且带准确时长，并记 lastAlertAt。
test("noteTick 达阈值首次告警并记 lastAlertAt", () => {
  const state: AlertState = { downSince: T, lastAlertAt: null };
  const { state: next, alert } = noteTick(state, T + 30000, policy);
  assert.deepEqual(alert, { kind: "down", downMs: 30000 });
  assert.deepEqual(next, { downSince: T, lastAlertAt: T + 30000 });
});

// 紧接着再 tick：未到重复间隔，不重复告警。
test("noteTick 首次告警后不立即重复", () => {
  const state: AlertState = { downSince: T, lastAlertAt: T + 30000 };
  const { state: next, alert } = noteTick(state, T + 31000, policy);
  assert.equal(alert, null);
  assert.deepEqual(next, state);
});

// repeatMs=0：只在断开时发一条，之后永不再告警。
test("noteTick repeatMs=0 永不再告警", () => {
  const state: AlertState = { downSince: T, lastAlertAt: T + 30000 };
  const { alert } = noteTick(state, T + 99999999, { offlineAfterMs: 30000, repeatMs: 0 });
  assert.equal(alert, null);
});

// repeatMs>0 到点：再发一条 down 并刷新 lastAlertAt。
test("noteTick repeatMs 到点再次告警", () => {
  const state: AlertState = { downSince: T, lastAlertAt: T + 30000 };
  const { state: next, alert } = noteTick(state, T + 30000 + 600000, policy);
  assert.deepEqual(alert, { kind: "down", downMs: 630000 });
  assert.deepEqual(next, { downSince: T, lastAlertAt: T + 630000 });
});

// 从未断过：静默，状态清空（本来就没断）。
test("noteUp 从未断开时不告警", () => {
  const { state, alert } = noteUp({ downSince: null, lastAlertAt: null }, T);
  assert.equal(alert, null);
  assert.deepEqual(state, { downSince: null, lastAlertAt: null });
});

// 断过但没到告警点就恢复：不告警，状态照常清空。
test("noteUp 断过但未告警时静默并清空", () => {
  const { state, alert } = noteUp({ downSince: T, lastAlertAt: null }, T + 5000);
  assert.equal(alert, null);
  assert.deepEqual(state, { downSince: null, lastAlertAt: null });
});

// 告过警后恢复：返回 up 且时长正确，状态清空。
test("noteUp 告过警时返回 up 与断开时长", () => {
  const { state, alert } = noteUp({ downSince: T, lastAlertAt: T + 30000 }, T + 120000);
  assert.deepEqual(alert, { kind: "up", downMs: 120000 });
  assert.deepEqual(state, { downSince: null, lastAlertAt: null });
});

// 纯函数不得改动入参对象。
test("三个状态函数都不修改入参", () => {
  const down: AlertState = { downSince: null, lastAlertAt: null };
  noteDown(down, T);
  assert.deepEqual(down, { downSince: null, lastAlertAt: null });

  const ticking: AlertState = { downSince: T, lastAlertAt: null };
  noteTick(ticking, T + 30000, policy);
  assert.deepEqual(ticking, { downSince: T, lastAlertAt: null });

  const up: AlertState = { downSince: T, lastAlertAt: T + 1000 };
  noteUp(up, T + 5000);
  assert.deepEqual(up, { downSince: T, lastAlertAt: T + 1000 });
});

// 秒档：不足 1 分钟直接报秒。
test("formatDuration 秒档", () => {
  assert.equal(formatDuration(0), "0 秒");
  assert.equal(formatDuration(45000), "45 秒");
  assert.equal(formatDuration(59999), "59 秒");
});

// 分秒档：整分取余数秒。
test("formatDuration 分秒档", () => {
  assert.equal(formatDuration(60000), "1 分 0 秒");
  assert.equal(formatDuration(125000), "2 分 5 秒");
});

// 负数按 0 处理。
test("formatDuration 负数按 0", () => {
  assert.equal(formatDuration(-5000), "0 秒");
});

// URL 末尾斜杠被剥，topic 被 encode，正文是纯文本，元数据走请求头。
test("ntfyRequest 拼装告警请求", () => {
  const { url, init } = ntfyRequest({
    url: "https://ntfy.example///",
    topic: "a b/c",
    title: "NotRainMeow 离线",
    message: "已断开 5 秒",
    priority: 5,
    timeoutMs: 10000,
  });
  assert.equal(url, "https://ntfy.example/a%20b%2Fc");
  assert.equal(init.method, "POST");
  assert.equal(init.headers["Content-Type"], "text/plain; charset=utf-8");
  assert.equal(init.headers["X-Priority"], "5");
  assert.equal(init.headers["X-Tags"], "rotating_light");
  // 中文标题按 utf8→latin1 塞进头，服务端还原后必须与原标题逐字节相同。
  assert.equal(Buffer.from(init.headers["X-Title"], "latin1").toString("utf8"), "NotRainMeow 离线");
  assert.equal(init.headers.Authorization, undefined);
  assert.equal(init.body, "已断开 5 秒");
});

// 恢复告警用 priority 3 + 对勾图标；有 token 时带 Bearer。
test("ntfyRequest 恢复告警带 Bearer 鉴权", () => {
  const { init } = ntfyRequest({
    url: "https://ntfy.example",
    topic: "t",
    token: "x",
    title: "NotRainMeow 已恢复",
    message: "已恢复",
    priority: 3,
    timeoutMs: 10000,
  });
  assert.equal(init.headers.Authorization, "Bearer x");
  assert.equal(init.headers["X-Priority"], "3");
  assert.equal(init.headers["X-Tags"], "white_check_mark");
  assert.equal(Buffer.from(init.headers["X-Title"], "latin1").toString("utf8"), "NotRainMeow 已恢复");
  assert.equal(init.body, "已恢复");
});
