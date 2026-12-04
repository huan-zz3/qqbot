/**
 * config-reload.test.ts —— `/重载`（src/config-reload.ts）集成测试。
 *
 * 覆盖：热生效键真的改了 config；启动期注入键进 restartOnly 但 config 值也更新；
 * 非法值整批拒绝且回滚 process.env 与 config；.env 不存在拒绝；删除键回退默认值；
 * BOT_BANNED_USERS 进 config.bot.bannedUsers；封禁∩管理员报错；unknown 报出无关键；
 * 人设文件被重新读取。
 *
 * 注意：config.ts 在 import 时读 process.env（并加载 .env），所以先设 env、再动态 import。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// 必须在动态 import 之前设置：测试不读仓库 .env，且不因缺识图解 key 被校验拦住。
process.env.NODE_TEST_CONTEXT = "1";
process.env.LOG_LEVEL = "silent";
process.env.DEEPSEEK_API_KEY = "test-key";
process.env.IMAGES_ENABLED = "false";
process.env.STICKERS_ENABLED = "false";

const { config } = await import("../src/config.js");
const { reloadConfig, ConfigReloadError } = await import("../src/config-reload.js");

const dirs: string[] = [];

/** 在临时目录里写一个 .env 并返回路径（lines 为空即空文件）。 */
function envFile(lines: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), "config-reload-"));
  dirs.push(dir);
  const path = join(dir, ".env");
  writeFileSync(path, lines.length > 0 ? `${lines.join("\n")}\n` : "");
  return path;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** 调 reloadConfig 并断言抛 ConfigReloadError，返回错误文案。 */
function expectReloadError(fn: () => void): string[] {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof ConfigReloadError, `期望 ConfigReloadError，实际 ${String(error)}`);
    return error.errors;
  }
  assert.fail("期望 reloadConfig 抛错，实际成功");
}

test("a hot key takes effect immediately", () => {
  const path = envFile(["GATE_GROUP_THRESHOLD=0.9"]);
  const result = reloadConfig(path);
  assert.equal(config.gate.groupThreshold, 0.9);
  assert.ok(result.changed.includes("GATE_GROUP_THRESHOLD"));
  assert.ok(!result.restartOnly.includes("GATE_GROUP_THRESHOLD"));
  assert.equal(result.persona.on, false);
});

test("a startup-only key is reported as restartOnly but still written into config", () => {
  const path = envFile(["OPENCODE_COMMAND=/opt/oc"]);
  const result = reloadConfig(path);
  assert.equal(config.opencode.command, "/opt/oc");
  assert.ok(result.changed.includes("OPENCODE_COMMAND"));
  assert.ok(result.restartOnly.includes("OPENCODE_COMMAND"));
});

test("an invalid value rejects the whole reload and rolls back", () => {
  reloadConfig(envFile(["GATE_GROUP_THRESHOLD=0.9"]));
  assert.equal(config.gate.groupThreshold, 0.9);

  const errors = expectReloadError(() => reloadConfig(envFile(["GATE_GROUP_THRESHOLD=abc"])));
  assert.ok(errors.some((line) => line.includes("GATE_GROUP_THRESHOLD=abc")), errors.join(" | "));
  // config 保持旧值，process.env 也回到调用前。
  assert.equal(config.gate.groupThreshold, 0.9);
  assert.equal(process.env.GATE_GROUP_THRESHOLD, "0.9");
});

test("a missing .env is rejected instead of clearing injected keys", () => {
  const dir = mkdtempSync(join(tmpdir(), "config-reload-"));
  dirs.push(dir);
  const errors = expectReloadError(() => reloadConfig(join(dir, ".env")));
  assert.ok(errors[0]!.startsWith("找不到"), errors.join(" | "));
});

test("removing a key from .env falls back to the default", () => {
  const path = envFile(["GATE_GROUP_THRESHOLD=0.9"]);
  reloadConfig(path);
  assert.equal(config.gate.groupThreshold, 0.9);

  writeFileSync(path, "");
  const result = reloadConfig(path);
  assert.equal(config.gate.groupThreshold, 0.6);
  assert.equal(process.env.GATE_GROUP_THRESHOLD, undefined);
  assert.ok(result.changed.includes("GATE_GROUP_THRESHOLD"));
});

test("BOT_BANNED_USERS lands in config.bot.bannedUsers", () => {
  reloadConfig(envFile(["BOT_BANNED_USERS=123,456"]));
  assert.deepEqual([...config.bot.bannedUsers].sort((a, b) => a - b), [123, 456]);
});

test("a banned admin is rejected (would lock the only administrator out)", () => {
  const errors = expectReloadError(() => reloadConfig(envFile(["BOT_ADMIN_USERS=42", "BOT_BANNED_USERS=42"])));
  assert.ok(errors.some((line) => line.includes("有交集")), errors.join(" | "));
  assert.equal(config.bot.bannedUsers.has(42), false);
});

test("unused keys in .env are reported as unknown, not as changed", () => {
  const result = reloadConfig(envFile(["NOT_A_REAL_KEY=1"]));
  assert.deepEqual(result.unknown, ["NOT_A_REAL_KEY"]);
  assert.equal(result.changed.includes("NOT_A_REAL_KEY"), false);
  assert.equal(process.env.NOT_A_REAL_KEY, "1");
});

test("the persona file is re-read on reload", () => {
  const dir = mkdtempSync(join(tmpdir(), "config-reload-"));
  dirs.push(dir);
  const persona = join(dir, "PERSONA.txt");
  writeFileSync(persona, "第一条准则\n第二条准则\n");

  const result = reloadConfig(envFile([`BOT_PERSONA_FILE=${persona}`]));
  assert.equal(config.bot.personaFile, persona);
  assert.equal(config.bot.personaRules, "第一条准则\n第二条准则");
  assert.deepEqual(result.persona, { on: true, chars: config.bot.personaRules.length });
  assert.ok(result.warnings.some((line) => line.includes("人设文件")), result.warnings.join(" | "));

  // 清掉后期望回到「无准则」。
  reloadConfig(envFile());
  assert.equal(config.bot.personaFile, "");
  assert.equal(config.bot.personaRules, "");
});

// —— GEN_OUTPUT_COMPRESSION 数字校验（回退测试：非数字会在请求体里变成 NaN→null）——

// 生图启用的最小合法配置：apiBaseUrl 必填，其余走默认值（导演随 LLM_PROVIDER，不再单独配模型）。
const GEN_VALID = ["GEN_ENABLED=true", "GEN_API_BASE_URL=http://127.0.0.1:1"];

test("a non-numeric GEN_OUTPUT_COMPRESSION rejects the whole reload", () => {
  const errors = expectReloadError(() => reloadConfig(envFile([...GEN_VALID, "GEN_OUTPUT_COMPRESSION=abc"])));
  assert.ok(errors.some((line) => line.includes("GEN_OUTPUT_COMPRESSION")), errors.join(" | "));
  // 整批拒绝：config 保持旧值（默认关闭）。
  assert.equal(config.gen.enabled, false);
});

test("an out-of-range GEN_OUTPUT_COMPRESSION rejects the whole reload", () => {
  for (const value of ["101", "-1"]) {
    const errors = expectReloadError(() => reloadConfig(envFile([...GEN_VALID, `GEN_OUTPUT_COMPRESSION=${value}`])));
    assert.ok(errors.some((line) => line.includes("GEN_OUTPUT_COMPRESSION")), `${value}: ${errors.join(" | ")}`);
    assert.equal(config.gen.enabled, false);
  }
});

test("a non-integer GEN_OUTPUT_COMPRESSION rejects the whole reload", () => {
  const errors = expectReloadError(() => reloadConfig(envFile([...GEN_VALID, "GEN_OUTPUT_COMPRESSION=80.5"])));
  assert.ok(errors.some((line) => line.includes("GEN_OUTPUT_COMPRESSION")), errors.join(" | "));
  assert.equal(config.gen.enabled, false);
});

test("a missing GEN_OUTPUT_COMPRESSION reloads with the default 85", () => {
  const result = reloadConfig(envFile([...GEN_VALID]));
  assert.equal(config.gen.enabled, true);
  assert.equal(config.gen.outputCompression, "85");
  assert.ok(!result.unknown.includes("GEN_OUTPUT_COMPRESSION"));
  // 收尾：恢复默认关闭，避免污染后续用例。
  reloadConfig(envFile());
  assert.equal(config.gen.enabled, false);
});

test("GEN_OUTPUT_FORMAT=webp rejects the whole reload", () => {
  const errors = expectReloadError(() => reloadConfig(envFile([...GEN_VALID, "GEN_OUTPUT_FORMAT=webp"])));
  assert.ok(errors.some((line) => line.includes("GEN_OUTPUT_FORMAT")), errors.join(" | "));
  assert.equal(config.gen.enabled, false);
});

test("GEN_OUTPUT_FORMAT is case-insensitive and normalized to lowercase", () => {
  reloadConfig(envFile([...GEN_VALID, "GEN_OUTPUT_FORMAT=JPEG"]));
  assert.equal(config.gen.enabled, true);
  assert.equal(config.gen.outputFormat, "jpeg");
  reloadConfig(envFile());
  assert.equal(config.gen.enabled, false);
});

test("a numeric GEN_OUTPUT_COMPRESSION reloads without errors", () => {
  const result = reloadConfig(envFile([...GEN_VALID, "GEN_OUTPUT_COMPRESSION=80"]));
  assert.equal(config.gen.outputCompression, "80");
  assert.ok(!result.unknown.includes("GEN_OUTPUT_COMPRESSION"));
});

// —— 今日女友按群配额（TODAY_GIRL_<n>_GROUPS / _QUOTA）热生效 ——

// 启用今日女友的最小完整 env：默认配额合法 + GEN 配齐 + 编号组 #1 覆盖群 300。
const TG_READY = [
  "BOT_GROUPS=100,200,300",
  "TODAY_GIRL_ENABLED=true",
  "GEN_ENABLED=true",
  "GEN_API_BASE_URL=http://127.0.0.1:1",
  "TODAY_GIRL_QUOTA=04:00-24:00:1",
  "TODAY_GIRL_1_GROUPS=300",
  "TODAY_GIRL_1_QUOTA=08:00-12:00:2",
];

test("today-girl numbered quota keys take effect immediately (not restartOnly)", () => {
  const result = reloadConfig(envFile(TG_READY));
  assert.equal(config.todayGirl.quotaOverrides.get(300)?.quota, "08:00-12:00:2");
  assert.equal(config.todayGirl.quotaOverrides.get(300)?.source, "#1");
  assert.equal(config.todayGirl.effectiveGroups.has(300), true);
  assert.ok(result.changed.includes("TODAY_GIRL_1_GROUPS"), result.changed.join(" | "));
  assert.ok(result.changed.includes("TODAY_GIRL_1_QUOTA"), result.changed.join(" | "));
  assert.ok(!result.restartOnly.includes("TODAY_GIRL_1_GROUPS"), result.restartOnly.join(" | "));
  assert.ok(!result.restartOnly.includes("TODAY_GIRL_1_QUOTA"), result.restartOnly.join(" | "));
});

test("an invalid numbered quota rejects the whole reload and keeps the old override", () => {
  reloadConfig(envFile(TG_READY));
  assert.equal(config.todayGirl.quotaOverrides.get(300)?.quota, "08:00-12:00:2");

  const errors = expectReloadError(() =>
    reloadConfig(
      envFile([
        "BOT_GROUPS=100,200,300",
        "TODAY_GIRL_ENABLED=true",
        "GEN_ENABLED=true",
        "GEN_API_BASE_URL=http://127.0.0.1:1",
        "TODAY_GIRL_QUOTA=04:00-24:00:1",
        "TODAY_GIRL_1_GROUPS=300",
        "TODAY_GIRL_1_QUOTA=08:00-12:00:0",
      ]),
    ),
  );
  assert.ok(errors.some((line) => line.includes("TODAY_GIRL_1_QUOTA")), errors.join(" | "));
  // 整批拒绝：config 仍指向旧的合法覆盖。
  assert.equal(config.todayGirl.quotaOverrides.get(300)?.quota, "08:00-12:00:2");
});

test("removing the numbered keys falls back to the default quota and group list", () => {
  reloadConfig(envFile(TG_READY));
  assert.equal(config.todayGirl.quotaOverrides.size, 1);

  const result = reloadConfig(
    envFile([
      "BOT_GROUPS=100,200",
      "TODAY_GIRL_ENABLED=true",
      "GEN_ENABLED=true",
      "GEN_API_BASE_URL=http://127.0.0.1:1",
      "TODAY_GIRL_GROUPS=200",
      "TODAY_GIRL_QUOTA=04:00-24:00:1",
    ]),
  );
  assert.equal(config.todayGirl.quotaOverrides.size, 0);
  assert.ok(result.changed.includes("TODAY_GIRL_1_GROUPS"), result.changed.join(" | "));
  assert.equal(config.todayGirl.effectiveGroups.has(200), true);
  assert.equal(config.todayGirl.effectiveGroups.has(300), false);

  // 收尾：关掉今日女友，避免污染后续用例。
  reloadConfig(envFile(["TODAY_GIRL_ENABLED=false"]));
  assert.equal(config.todayGirl.enabled, false);
});
