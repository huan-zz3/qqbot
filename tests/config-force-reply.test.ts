/**
 * config-force-reply.test.ts —— 强制回复按群配置（默认组 + 编号组覆盖）解析与校验。
 *
 * 覆盖：默认组解析；编号组覆盖默认组/更小编号组并记录 conflicts；编号组跳号；_MODE 继承全局与覆盖；
 * 非法 messages / mode / 群不在 BOT_GROUPS 被 validate 拒绝；image 组 + GEN_ENABLED=false 被拒绝；
 * 缺 GROUPS 的孤儿编号组记 issue；applyConfig 对 groups Map 整体替换（不残留旧群）。
 *
 * 注意：buildConfig 每次调用都现读 process.env，故每个用例先 reset 再设 env、再调 buildConfig。
 * NODE_TEST_CONTEXT 置位后 config.ts 不读本地 .env，用例之间互不污染。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

process.env.NODE_TEST_CONTEXT = "1";
process.env.LOG_LEVEL = "silent";
process.env.DEEPSEEK_API_KEY = "test-key";
process.env.IMAGES_ENABLED = "false";
process.env.STICKERS_ENABLED = "false";

const { applyConfig, buildConfig, config, configBuildMeta, MEDIA_WAIT_MS } = await import("../src/config.js");
const { validateConfig } = await import("../src/config-validate.js");

// 清掉上一用例留下的强制回复变量与生图开关，恢复基线。
function reset(): void {
  for (const key of Object.keys(process.env)) {
    if (/^GATE_FORCE_REPLY_/.test(key)) delete process.env[key];
  }
  delete process.env.GEN_ENABLED;
  process.env.BOT_GROUPS = "100,200";
}

test("the default group applies the global messages and text mode", () => {
  reset();
  process.env.GATE_FORCE_REPLY_ENABLED = "true";
  process.env.GATE_FORCE_REPLY_GROUPS = "100,200";
  process.env.GATE_FORCE_REPLY_MESSAGES = "5";

  const cfg = buildConfig();
  assert.deepEqual([...cfg.gate.forceReply.groups.keys()], [100, 200]);
  for (const id of [100, 200]) {
    const group = cfg.gate.forceReply.groups.get(id)!;
    assert.equal(group.messages, 5);
    assert.equal(group.mode, "text");
    assert.equal(group.source, "默认组");
  }
  assert.deepEqual(cfg.gate.forceReply.conflicts, []);
});

test("a numbered group overrides the default group and records a conflict", () => {
  reset();
  process.env.GATE_FORCE_REPLY_GROUPS = "100";
  process.env.GATE_FORCE_REPLY_MESSAGES = "5";
  process.env.GATE_FORCE_REPLY_1_GROUPS = "100";
  process.env.GATE_FORCE_REPLY_1_MESSAGES = "9";
  process.env.GATE_FORCE_REPLY_1_MODE = "image";

  const cfg = buildConfig();
  const group = cfg.gate.forceReply.groups.get(100)!;
  assert.equal(group.messages, 9);
  assert.equal(group.mode, "image");
  assert.equal(group.source, "#1");
  assert.equal(cfg.gate.forceReply.conflicts.length, 1);
  assert.match(cfg.gate.forceReply.conflicts[0]!, /群 100/);
  assert.match(cfg.gate.forceReply.conflicts[0]!, /默认组/);
  assert.match(cfg.gate.forceReply.conflicts[0]!, /#1/);
});

test("numbered groups may skip numbers", () => {
  reset();
  process.env.GATE_FORCE_REPLY_1_GROUPS = "100";
  process.env.GATE_FORCE_REPLY_1_MESSAGES = "4";
  process.env.GATE_FORCE_REPLY_3_GROUPS = "200";
  process.env.GATE_FORCE_REPLY_3_MESSAGES = "6";

  const cfg = buildConfig();
  assert.deepEqual([...cfg.gate.forceReply.groups.keys()], [100, 200]);
  assert.equal(cfg.gate.forceReply.groups.get(100)!.source, "#1");
  assert.equal(cfg.gate.forceReply.groups.get(200)!.source, "#3");
});

test("mode is inherited from the global setting unless the numbered group overrides it", () => {
  reset();
  process.env.GATE_FORCE_REPLY_MODE = "IMAGE"; // 大小写不敏感，转小写
  process.env.GATE_FORCE_REPLY_1_GROUPS = "100";
  process.env.GATE_FORCE_REPLY_1_MESSAGES = "3";
  // #1 不写 MODE → 继承全局 image
  process.env.GATE_FORCE_REPLY_2_GROUPS = "200";
  process.env.GATE_FORCE_REPLY_2_MESSAGES = "4";
  process.env.GATE_FORCE_REPLY_2_MODE = "text"; // #2 覆盖全局

  const cfg = buildConfig();
  assert.equal(cfg.gate.forceReply.groups.get(100)!.mode, "image");
  assert.equal(cfg.gate.forceReply.groups.get(200)!.mode, "text");
});

test("a later numbered group overrides an earlier one and records a conflict", () => {
  reset();
  process.env.GATE_FORCE_REPLY_1_GROUPS = "100";
  process.env.GATE_FORCE_REPLY_1_MESSAGES = "4";
  process.env.GATE_FORCE_REPLY_2_GROUPS = "100";
  process.env.GATE_FORCE_REPLY_2_MESSAGES = "8";
  process.env.GATE_FORCE_REPLY_2_MODE = "image";

  const cfg = buildConfig();
  const group = cfg.gate.forceReply.groups.get(100)!;
  assert.equal(group.messages, 8);
  assert.equal(group.mode, "image");
  assert.equal(group.source, "#2");
  assert.equal(cfg.gate.forceReply.conflicts.length, 1);
  assert.match(cfg.gate.forceReply.conflicts[0]!, /#1/);
  assert.match(cfg.gate.forceReply.conflicts[0]!, /#2/);
});

test("an orphan numbered group without GROUPS is reported in issues", () => {
  reset();
  process.env.GATE_FORCE_REPLY_1_MESSAGES = "9";

  buildConfig();
  const meta = configBuildMeta();
  assert.ok(
    meta.issues.some((line) => line.includes("GATE_FORCE_REPLY_1_GROUPS") && line.includes("#1")),
    meta.issues.join(" | "),
  );
});

test("applyConfig replaces the groups Map wholesale", () => {
  reset();
  process.env.GATE_FORCE_REPLY_GROUPS = "100";
  process.env.GATE_FORCE_REPLY_MESSAGES = "5";
  applyConfig(buildConfig());
  assert.deepEqual([...config.gate.forceReply.groups.keys()], [100]);

  // 群从默认组 100 换成编号组 #1 的 200：整体替换后不得残留 100。
  delete process.env.GATE_FORCE_REPLY_GROUPS;
  process.env.GATE_FORCE_REPLY_1_GROUPS = "200";
  process.env.GATE_FORCE_REPLY_1_MESSAGES = "7";
  applyConfig(buildConfig());
  assert.deepEqual([...config.gate.forceReply.groups.keys()], [200]);
  assert.equal(config.gate.forceReply.groups.get(200)!.messages, 7);
});

test("a non-positive messages value is rejected by validate", () => {
  reset();
  process.env.GATE_FORCE_REPLY_ENABLED = "true";
  process.env.GATE_FORCE_REPLY_GROUPS = "100";
  process.env.GATE_FORCE_REPLY_MESSAGES = "0";

  const errors = validateConfig(buildConfig(), MEDIA_WAIT_MS);
  assert.ok(errors.some((line) => line.includes("条数")) , errors.join(" | "));
  assert.ok(errors.some((line) => line.includes("群 100")), errors.join(" | "));
});

test("an unknown mode is rejected by validate", () => {
  reset();
  process.env.GATE_FORCE_REPLY_ENABLED = "true";
  process.env.GATE_FORCE_REPLY_GROUPS = "100";
  process.env.GATE_FORCE_REPLY_MESSAGES = "3";
  process.env.GATE_FORCE_REPLY_MODE = "weird";

  const errors = validateConfig(buildConfig(), MEDIA_WAIT_MS);
  assert.ok(errors.some((line) => line.includes("text/image")), errors.join(" | "));
  assert.ok(errors.some((line) => line.includes("weird")), errors.join(" | "));
});

test("a group outside BOT_GROUPS is rejected by validate", () => {
  reset();
  process.env.GATE_FORCE_REPLY_ENABLED = "true";
  process.env.GATE_FORCE_REPLY_GROUPS = "999";
  process.env.GATE_FORCE_REPLY_MESSAGES = "3";

  const errors = validateConfig(buildConfig(), MEDIA_WAIT_MS);
  assert.ok(errors.some((line) => line.includes("999") && line.includes("BOT_GROUPS")), errors.join(" | "));
});

test("an image group requires GEN_ENABLED", () => {
  reset();
  process.env.GATE_FORCE_REPLY_ENABLED = "true";
  process.env.GATE_FORCE_REPLY_GROUPS = "100";
  process.env.GATE_FORCE_REPLY_MESSAGES = "3";
  process.env.GATE_FORCE_REPLY_MODE = "image";

  const errors = validateConfig(buildConfig(), MEDIA_WAIT_MS);
  assert.ok(errors.some((line) => line.includes("image") && line.includes("GEN_ENABLED")), errors.join(" | "));
});
