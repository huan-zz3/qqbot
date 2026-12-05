/**
 * config-today-girl.test.ts —— 今日女友配置段（TODAY_GIRL_*）的解析与纯配置校验。
 *
 * 覆盖：默认值；RECIPES 空串回退 ["photo"]、STYLES 列表切分；validateConfig 在启用时对
 * QUOTA / DAY_START_HOUR / NOTE_MAX_CHARS / RECIPES / 生效群 / 群范围 / GEN_ENABLED 的判错；
 * RESTART_ONLY 判定（isRestartOnly）。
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

const { buildConfig, configBuildMeta, MEDIA_WAIT_MS } = await import("../src/config.js");
const { validateConfig } = await import("../src/config-validate.js");
const { isRestartOnly } = await import("../src/config-reload.js");

// 清掉上一用例留下的今日女友变量，恢复基线（BOT_GROUPS 固定成两群）。
function reset(): void {
  for (const key of Object.keys(process.env)) {
    if (/^TODAY_GIRL_/.test(key)) delete process.env[key];
  }
  delete process.env.GEN_ENABLED;
  delete process.env.GEN_API_BASE_URL;
  process.env.BOT_GROUPS = "100,200";
}

/** 把 GEN 必需项配齐，避免校验噪音干扰断言。 */
function enableGen(): void {
  process.env.GEN_ENABLED = "true";
  process.env.GEN_API_BASE_URL = "http://127.0.0.1:1";
}

/** 启用今日女友的最小合法底座：默认配额合法 + GEN 配齐 + 三个 BOT_GROUPS。 */
function enabledReady(botGroups = "100,200,300"): void {
  reset();
  enableGen();
  process.env.BOT_GROUPS = botGroups;
  process.env.TODAY_GIRL_ENABLED = "true";
  process.env.TODAY_GIRL_QUOTA = "04:00-24:00:1";
}

/** 校验并返回错误列表；调用方用 .some 断言文案。 */
function todayGirlErrors(): string[] {
  return validateConfig(buildConfig(), MEDIA_WAIT_MS);
}

test("默认值：关闭、04 点切日、recipes=[photo]、默认文案与路径", () => {
  reset();
  const cfg = buildConfig();
  assert.equal(cfg.todayGirl.enabled, false);
  assert.equal(cfg.todayGirl.groups.size, 0);
  assert.equal(cfg.todayGirl.dayStartHour, 4);
  assert.equal(cfg.todayGirl.quota, "");
  assert.deepEqual(cfg.todayGirl.styles, []);
  assert.deepEqual(cfg.todayGirl.recipes, ["photo"]);
  assert.equal(cfg.todayGirl.text, "{name}宝，今日份的女友，只此一日～");
  assert.equal(cfg.todayGirl.noteMaxChars, 300);
  assert.equal(cfg.todayGirl.dir, "data/today-girl");
  assert.equal(cfg.todayGirl.tagDir, "assets/today-girl-v8");
  assert.equal(cfg.todayGirl.directorPrompt, "");
  assert.match(cfg.todayGirl.prompt, /今日女友/);
});

test("TODAY_GIRL_PROMPT：留空回退内置默认，配置后取配置值", () => {
  reset();
  const fallback = buildConfig().todayGirl.prompt;
  assert.ok(fallback.length > 0);
  assert.match(fallback, /纯属虚构/);

  process.env.TODAY_GIRL_PROMPT = "自定义功能说明（测试用）";
  assert.equal(buildConfig().todayGirl.prompt, "自定义功能说明（测试用）");

  process.env.TODAY_GIRL_PROMPT = "   ";
  assert.equal(buildConfig().todayGirl.prompt, fallback);
});

test("RECIPES 空串回退 [photo]；STYLES 按逗号切分", () => {
  reset();
  process.env.TODAY_GIRL_RECIPES = "";
  process.env.TODAY_GIRL_STYLES = "a,b";
  const cfg = buildConfig();
  assert.deepEqual(cfg.todayGirl.recipes, ["photo"]);
  assert.deepEqual(cfg.todayGirl.styles, ["a", "b"]);
});

test("默认配置（ENABLED=false）不追加任何今日女友错误", () => {
  reset();
  const cfg = buildConfig();
  const errors = validateConfig(cfg, MEDIA_WAIT_MS);
  assert.deepEqual(errors.filter((line) => line.includes("TODAY_GIRL")), []);
});

test("启用时缺 QUOTA 判错", () => {
  reset();
  enableGen();
  process.env.TODAY_GIRL_ENABLED = "true";
  const errors = validateConfig(buildConfig(), MEDIA_WAIT_MS);
  assert.ok(errors.some((line) => line.includes("TODAY_GIRL_QUOTA")), errors.join(" | "));
});

test("启用时 DAY_START_HOUR=24 判错", () => {
  reset();
  enableGen();
  process.env.TODAY_GIRL_ENABLED = "true";
  process.env.TODAY_GIRL_QUOTA = "04:00-24:00:1";
  process.env.TODAY_GIRL_DAY_START_HOUR = "24";
  const errors = validateConfig(buildConfig(), MEDIA_WAIT_MS);
  assert.ok(
    errors.some((line) => line.includes("TODAY_GIRL_DAY_START_HOUR") && line.includes("0–23")),
    errors.join(" | "),
  );
});

test("启用时 NOTE_MAX_CHARS=0 判错", () => {
  reset();
  enableGen();
  process.env.TODAY_GIRL_ENABLED = "true";
  process.env.TODAY_GIRL_QUOTA = "04:00-24:00:1";
  process.env.TODAY_GIRL_NOTE_MAX_CHARS = "0";
  const errors = validateConfig(buildConfig(), MEDIA_WAIT_MS);
  assert.ok(errors.some((line) => line.includes("TODAY_GIRL_NOTE_MAX_CHARS")), errors.join(" | "));
});

test("启用时 RECIPES 含非法值判错", () => {
  reset();
  enableGen();
  process.env.TODAY_GIRL_ENABLED = "true";
  process.env.TODAY_GIRL_QUOTA = "04:00-24:00:1";
  process.env.TODAY_GIRL_RECIPES = "photo2";
  const errors = validateConfig(buildConfig(), MEDIA_WAIT_MS);
  assert.ok(
    errors.some((line) => line.includes("TODAY_GIRL_RECIPES") && line.includes("photo2")),
    errors.join(" | "),
  );
});

test("启用时生效群为空（GROUPS 与 BOT_GROUPS 都空）判错", () => {
  reset();
  enableGen();
  process.env.BOT_GROUPS = "";
  process.env.TODAY_GIRL_ENABLED = "true";
  process.env.TODAY_GIRL_QUOTA = "04:00-24:00:1";
  const errors = validateConfig(buildConfig(), MEDIA_WAIT_MS);
  assert.ok(errors.some((line) => line.includes("未配置任何生效群")), errors.join(" | "));
});

test("启用时 GROUPS 不含 BOT_GROUPS 外的群判错", () => {
  reset();
  enableGen();
  process.env.TODAY_GIRL_ENABLED = "true";
  process.env.TODAY_GIRL_QUOTA = "04:00-24:00:1";
  process.env.TODAY_GIRL_GROUPS = "100,999";
  const errors = validateConfig(buildConfig(), MEDIA_WAIT_MS);
  assert.ok(
    errors.some((line) => line.includes("TODAY_GIRL_GROUPS") && line.includes("999")),
    errors.join(" | "),
  );
});

test("启用时 GEN_ENABLED=false 判错（复用生图后端）", () => {
  reset();
  process.env.TODAY_GIRL_ENABLED = "true";
  process.env.TODAY_GIRL_QUOTA = "04:00-24:00:1";
  const errors = validateConfig(buildConfig(), MEDIA_WAIT_MS);
  assert.ok(
    errors.some((line) => line.includes("TODAY_GIRL_ENABLED=true") && line.includes("GEN_ENABLED=false")),
    errors.join(" | "),
  );
});

test("RESTART_ONLY：开关/切日点/目录需重启，文案与其它 TODAY_GIRL_* 热生效", () => {
  assert.equal(isRestartOnly("TODAY_GIRL_ENABLED"), true);
  assert.equal(isRestartOnly("TODAY_GIRL_DAY_START_HOUR"), true);
  assert.equal(isRestartOnly("TODAY_GIRL_DIR"), true);
  assert.equal(isRestartOnly("TODAY_GIRL_TAG_DIR"), true);
  assert.equal(isRestartOnly("TODAY_GIRL_TEXT"), false);
  assert.equal(isRestartOnly("TODAY_GIRL_GROUPS"), false);
  assert.equal(isRestartOnly("TODAY_GIRL_QUOTA"), false);
});

// —— 按群配额（TODAY_GIRL_<n>_GROUPS / TODAY_GIRL_<n>_QUOTA）——

test("编号组：只给 _1_GROUPS/_1_QUOTA 时覆盖该群配额，未配 TODAY_GIRL_GROUPS 不回退 BOT_GROUPS", () => {
  reset();
  enableGen();
  process.env.BOT_GROUPS = "100,200,300";
  process.env.TODAY_GIRL_ENABLED = "true";
  process.env.TODAY_GIRL_QUOTA = "04:00-24:00:1";
  process.env.TODAY_GIRL_1_GROUPS = "300";
  process.env.TODAY_GIRL_1_QUOTA = "08:00-12:00:1";
  const cfg = buildConfig();

  const override = cfg.todayGirl.quotaOverrides.get(300);
  assert.ok(override, "群 300 应有配额覆盖");
  assert.equal(override.quota, "08:00-12:00:1");
  assert.equal(override.source, "#1");
  // TODAY_GIRL_GROUPS 为空 + 有编号组 → 只用编号组群，不含 100/200。
  assert.deepEqual([...cfg.todayGirl.effectiveGroups].sort((a, b) => a - b), [300]);

  const errors = validateConfig(cfg, MEDIA_WAIT_MS);
  assert.deepEqual(errors.filter((line) => line.includes("TODAY_GIRL")), []);
});

test("编号组：TODAY_GIRL_GROUPS 非空时与编号组群取并集", () => {
  reset();
  process.env.TODAY_GIRL_GROUPS = "100";
  process.env.TODAY_GIRL_1_GROUPS = "300";
  process.env.TODAY_GIRL_1_QUOTA = "08:00-12:00:1";
  const cfg = buildConfig();
  assert.deepEqual([...cfg.todayGirl.effectiveGroups].sort((a, b) => a - b), [100, 300]);
});

test("编号组：无编号组且 TODAY_GIRL_GROUPS 为空时 effectiveGroups 回退 BOT_GROUPS", () => {
  reset();
  const cfg = buildConfig();
  assert.deepEqual([...cfg.todayGirl.effectiveGroups].sort((a, b) => a - b), [100, 200]);
});

test("编号组缺 _1_QUOTA 判错", () => {
  enabledReady();
  process.env.TODAY_GIRL_1_GROUPS = "300";
  const errors = todayGirlErrors();
  assert.ok(errors.some((line) => line.includes("TODAY_GIRL_1_QUOTA")), errors.join(" | "));
});

test("编号组缺 _1_GROUPS 判错", () => {
  enabledReady();
  process.env.TODAY_GIRL_1_QUOTA = "08:00-12:00:1";
  const errors = todayGirlErrors();
  assert.ok(errors.some((line) => line.includes("TODAY_GIRL_1_GROUPS")), errors.join(" | "));
});

test("编号组 _1_GROUPS 键存在但全非法（abc）判错，不只 warn", () => {
  enabledReady();
  process.env.TODAY_GIRL_1_GROUPS = "abc";
  process.env.TODAY_GIRL_1_QUOTA = "04:00-24:00:1";
  const errors = todayGirlErrors();
  assert.ok(errors.some((line) => line.includes("TODAY_GIRL_1_GROUPS")), errors.join(" | "));
});

test("编号组 _1_QUOTA 全段 count=0 判错并提示 count>0", () => {
  enabledReady();
  process.env.TODAY_GIRL_1_GROUPS = "300";
  process.env.TODAY_GIRL_1_QUOTA = "08:00-12:00:0";
  const errors = todayGirlErrors();
  assert.ok(
    errors.some((line) => line.includes("TODAY_GIRL_1_QUOTA") && line.includes("count>0")),
    errors.join(" | "),
  );
});

test("编号组 _1_QUOTA 语法非法（99:00-99:99:1）判错", () => {
  enabledReady();
  process.env.TODAY_GIRL_1_GROUPS = "300";
  process.env.TODAY_GIRL_1_QUOTA = "99:00-99:99:1";
  const errors = todayGirlErrors();
  assert.ok(errors.some((line) => line.includes("TODAY_GIRL_1_QUOTA")), errors.join(" | "));
});

test("编号组 _1_GROUPS 的群不在 BOT_GROUPS 内判错（带来源键名与群号）", () => {
  enabledReady();
  process.env.TODAY_GIRL_1_GROUPS = "999";
  process.env.TODAY_GIRL_1_QUOTA = "04:00-24:00:1";
  const errors = todayGirlErrors();
  assert.ok(
    errors.some((line) => line.includes("TODAY_GIRL_1_GROUPS") && line.includes("999")),
    errors.join(" | "),
  );
});

test("同一群被两个编号组认领判错，文案同时点名 #1 与 #2", () => {
  enabledReady();
  process.env.TODAY_GIRL_1_GROUPS = "300";
  process.env.TODAY_GIRL_1_QUOTA = "04:00-24:00:1";
  process.env.TODAY_GIRL_2_GROUPS = "300";
  process.env.TODAY_GIRL_2_QUOTA = "04:00-24:00:2";
  const errors = todayGirlErrors();
  assert.ok(
    errors.some((line) => line.includes("#1") && line.includes("#2")),
    errors.join(" | "),
  );
});

test("RESTART_ONLY：编号组的 GROUPS/QUOTA 热生效", () => {
  assert.equal(isRestartOnly("TODAY_GIRL_1_GROUPS"), false);
  assert.equal(isRestartOnly("TODAY_GIRL_1_QUOTA"), false);
});

test("禁用时编号组配坏也不抛错、不报错，且两个键仍算已使用（/重载 不报 unknown）", () => {
  reset();
  process.env.TODAY_GIRL_ENABLED = "false";
  process.env.TODAY_GIRL_1_GROUPS = "abc";
  process.env.TODAY_GIRL_1_QUOTA = "bad";
  assert.doesNotThrow(() => buildConfig());

  const cfg = buildConfig();
  const errors = validateConfig(cfg, MEDIA_WAIT_MS);
  assert.deepEqual(errors.filter((line) => line.includes("TODAY_GIRL")), []);

  const used = configBuildMeta().usedKeys;
  assert.ok(used.has("TODAY_GIRL_1_GROUPS"), "编号组 GROUPS 键应记入 usedKeys");
  assert.ok(used.has("TODAY_GIRL_1_QUOTA"), "编号组 QUOTA 键应记入 usedKeys");
});
