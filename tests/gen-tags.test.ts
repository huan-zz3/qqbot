/**
 * gen-tags.test.ts —— 标签库采样器（src/gen/tags.ts）单元测试。
 *
 * 用真实的 v8 资产（仓库内 v8 资产（assets/today-girl-v8，含 library_v8/））做四配方抽样与格式/白名单断言；
 * 用「复制真库到 os.tmpdir() 再改坏」的方式构造坏数据（缺 axes.json、CSV 表头缺列、00_ 前缀文件）。
 * 覆盖：tags 首尾、zh 首尾与中文外壳、negative、同 seed 可复现、配方外轴的标签不出现、
 * BOM 剥离（第一个 CSV 带 BOM，未剥离则表头缺「轴」直接报错）、坏目录抛 TagLibraryError。
 */
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { loadTagLibrary, TagLibraryError, type TagRecipe } from "../src/gen/tags.js";

/** 真实资产目录（仓库内 v8 资产（assets/today-girl-v8，含 library_v8/））。 */
const REAL_DIR = join(process.cwd(), "assets", "today-girl-v8");
const RECIPES: TagRecipe[] = ["photo", "portrait", "fullbody", "scene"];
const EN_TAIL = "best quality, highres, natural skin texture";
/** 不应出现在任何配方输出里的轴。 */
const EXCLUDED_AXES = [
  "exposure", "body_state", "frame_rule", "underwear",
  "interaction", "background", "format", "head_feature",
];

/** 建一个独立临时目录，测试结束后递归清理。 */
function makeDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "qqbot-tags-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 把真实库整份复制到临时目录，供「改坏一处」的用例使用。 */
function copyLibrary(t: TestContext): string {
  const dir = makeDir(t);
  cpSync(REAL_DIR, dir, { recursive: true });
  return dir;
}

/** 断言 fn 抛 TagLibraryError，且错误信息包含给定的每个子串。 */
function assertTagError(fn: () => unknown, ...parts: string[]): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof TagLibraryError, `应抛 TagLibraryError，实际是：${error}`);
    for (const part of parts) {
      assert.ok(error.message.includes(part), `错误信息缺「${part}」：${error.message}`);
    }
    return true;
  });
}

/** 直接读真实 CSV 的「标签」列，用于构造配方外轴的标签集合。 */
function tagsOfAxes(axes: string[]): string[] {
  const wanted = new Set(axes);
  const libDir = join(REAL_DIR, "library_v8");
  const tags: string[] = [];
  for (const name of readdirSync(libDir)) {
    if (!name.endsWith(".csv") || name.startsWith("00_")) continue;
    const [headerLine, ...lines] = readFileSync(join(libDir, name), "utf8")
      .replace(/^\uFEFF/, "")
      .split(/\r?\n/);
    const header = (headerLine ?? "").split(",").map((cell) => cell.replace(/^"|"$/g, ""));
    const axisIndex = header.indexOf("轴");
    const tagIndex = header.indexOf("标签");
    if (axisIndex < 0 || tagIndex < 0) continue;
    for (const line of lines) {
      if (line.trim() === "") continue;
      const cells = line.split(",").map((cell) => cell.replace(/^"|"$/g, ""));
      const axis = cells[axisIndex] ?? "";
      const tag = cells[tagIndex] ?? "";
      if (wanted.has(axis) && tag !== "") tags.push(tag);
    }
  }
  return tags;
}

// 四个配方各抽 5 个 seed：tags 首尾固定、zh 以「一位」开头并以句号结尾、negative 非空且含 lowres。
test("all recipes produce well-formed tags, zh and negative", () => {
  const library = loadTagLibrary(REAL_DIR);
  assert.deepEqual(library.recipes(), RECIPES);
  for (const recipe of RECIPES) {
    for (let seed = 1; seed <= 5; seed++) {
      const sample = library.sample(recipe, seed);
      assert.equal(sample.recipe, recipe);
      assert.equal(sample.seed, seed);
      assert.ok(sample.tags.startsWith("1girl, solo, "), `${recipe}/${seed} tags 首部：${sample.tags}`);
      assert.ok(sample.tags.endsWith(EN_TAIL), `${recipe}/${seed} tags 尾部：${sample.tags}`);
      assert.ok(sample.zh.startsWith("一位"), `${recipe}/${seed} zh 首部：${sample.zh}`);
      assert.ok(sample.zh.endsWith("。"), `${recipe}/${seed} zh 尾部：${sample.zh}`);
      assert.ok(sample.zh.includes("东方女性"), `${recipe}/${seed} zh 缺「东方女性」：${sample.zh}`);
      assert.ok(sample.negative.length > 0);
      assert.ok(sample.negative.includes("lowres"));
    }
  }
});

// 同 seed 同结果：同一实例两次、两个实例各一次，都必须逐字节一致。
test("same seed reproduces the same sample across calls and instances", () => {
  const a = loadTagLibrary(REAL_DIR);
  const b = loadTagLibrary(REAL_DIR);
  for (const recipe of RECIPES) {
    const first = a.sample(recipe, 20261130);
    assert.deepEqual(a.sample(recipe, 20261130), first);
    assert.deepEqual(b.sample(recipe, 20261130), first);
    // 不同 seed 应给出不同结果（本库候选足够多，碰撞概率可忽略）。
    assert.notDeepEqual(a.sample(recipe, 20261131), first);
  }
});

// 服装相关中文：photo 与 fullbody 至少出现一种服装分支措辞。
test("photo and fullbody zh mention clothing", () => {
  const library = loadTagLibrary(REAL_DIR);
  for (const recipe of ["photo", "fullbody"] as const) {
    const zhAll = [1, 2, 3, 4, 5].map((seed) => library.sample(recipe, seed).zh);
    assert.ok(
      zhAll.some((zh) => zh.includes("身着") || zh.includes("上身穿")),
      `${recipe} 的 zh 里没有服装措辞：${zhAll.join(" | ")}`,
    );
  }
});

// tags 不得包含配方外轴的任何标签（内衣/暴露度/身体状态/互动/背景/画幅/头部非人特征）。
test("tags never contain tags from excluded axes", () => {  const library = loadTagLibrary(REAL_DIR);
  const excluded = new Set(tagsOfAxes(EXCLUDED_AXES));
  assert.ok(excluded.size > 0, "配方外轴的标签集合不应为空");
  for (const recipe of RECIPES) {
    for (let seed = 1; seed <= 20; seed++) {
      const tokens = library.sample(recipe, seed).tags.split(", ");
      for (const token of tokens) {
        assert.ok(!excluded.has(token), `${recipe}/${seed} 出现配方外轴标签 ${token}`);
      }
    }
  }
});

// 坏目录：不存在、空目录、缺 axes.json、CSV 表头缺列，全部抛 TagLibraryError。
test("loadTagLibrary rejects missing dir, empty dir, missing axes.json and bad header", (t) => {
  assertTagError(() => loadTagLibrary(join(makeDir(t), "missing")), "标签库目录不存在或不是目录");
  assertTagError(() => loadTagLibrary(makeDir(t)), "axes.json");

  const noAxes = copyLibrary(t);
  rmSync(join(noAxes, "axes.json"));
  assertTagError(() => loadTagLibrary(noAxes), "axes.json");

  const badHeader = copyLibrary(t);
  writeFileSync(
    join(badHeader, "library_v8", "10_body_type_体型.csv"),
    "\uFEFF轴,标签\nbody_type,slender\n",
  );
  assertTagError(() => loadTagLibrary(badHeader), "10_body_type_体型.csv", "表头缺少必需列");

  const badAux = copyLibrary(t);
  writeFileSync(join(badAux, "blockers.csv"), "触发标签\nbald\n");
  assertTagError(() => loadTagLibrary(badAux), "blockers.csv", "禁用轴");
});

// BOM：真实库的 CSV 是 utf-8-sig（第一个文件 10_body_type 带 BOM）；未剥离则表头缺「轴」直接报错。
// 这里显式确认「带 BOM 的副本能装载」且输出里没有残留 U+FEFF。
test("strips UTF-8 BOM from CSV headers", (t) => {
  const dir = copyLibrary(t);
  const header = readFileSync(join(dir, "library_v8", "10_body_type_体型.csv"), "utf8").slice(0, 1);
  assert.equal(header, "\uFEFF", "真实库第一个 CSV 应带 BOM");
  const library = loadTagLibrary(dir);
  for (const recipe of RECIPES) {
    const sample = library.sample(recipe, 7);
    assert.ok(!sample.tags.includes("\uFEFF"), `${recipe} tags 残留 BOM`);
    assert.ok(!sample.zh.includes("\uFEFF"), `${recipe} zh 残留 BOM`);
  }
});

// 00_ 前缀的 CSV 不参与：塞一个表头/内容都非法的 00_ 文件，装载仍然成功且其标签不进池。
test("skips 00_ prefixed CSVs entirely", (t) => {
  const dir = copyLibrary(t);
  writeFileSync(join(dir, "library_v8", "00_broken.csv"), "not,a,valid\nheader,row,here\n");
  writeFileSync(
    join(dir, "library_v8", "00_poison.csv"),
    "\uFEFF轴,子类,标签,中文译名,审美\npoison_axis,,poisoned_tag,毒标签,good\n",
  );
  const library = loadTagLibrary(dir);
  for (const recipe of RECIPES) {
    for (let seed = 1; seed <= 10; seed++) {
      const sample = library.sample(recipe, seed);
      assert.ok(!sample.tags.includes("poisoned_tag"), `${recipe}/${seed} 抽到了 00_ 文件里的标签`);
    }
  }
  // 00_poison 里的轴若被当成真实轴，axes.json 覆盖校验会失败；能装载即证明被跳过。
  assert.deepEqual(library.recipes(), RECIPES);
});

// 未知配方：运行时直接拒绝，不静默给默认配方。
test("sample rejects unknown recipe", () => {
  const library = loadTagLibrary(REAL_DIR);
  assertTagError(() => library.sample("bogus" as TagRecipe, 1), "未知配方");
});

// 负向词保留质量护栏，但不再压制多样性（发色/眼型/妆容/光影）。
test("negative keeps quality guards without blocking variety", () => {
  const library = loadTagLibrary(REAL_DIR);
  const negative = library.sample("portrait", 1).negative;
  for (const removed of ["asymmetric eyes", "harsh shadows", "heavy makeup", "shiny skin"]) {
    assert.ok(!negative.includes(removed), `negative 不应再含「${removed}」：${negative}`);
  }
  assert.ok(negative.includes("plastic skin"));
  assert.ok(negative.includes("lowres"));
});

// 放宽后的外观轴应能抽到非 good 标签，同时受保护轴（如瞳色）仍留在 good 池。
test("released appearance axes sample beyond good while protected axes stay good", () => {
  const library = loadTagLibrary(REAL_DIR);
  const samples = Array.from({ length: 60 }, (_, i) => library.sample("portrait", i + 1));
  const released = new Set([
    "frown", "sad", "open_mouth", "parted_lips", "tongue", "surprised", "singing",
    "raised_eyebrow", "excited", "puffy_cheeks", "sad_smile",
    "long_fingernails", "red_eyeshadow", "purple_eyeshadow", "sticker_on_face",
    "hikimayu", "black_eyeshadow", "grey_eyeshadow", "face_jewel", "glitter_makeup",
    "gyaru_makeup", "smokey_eyeshadow", "bronzer", "pink_eyeshadow",
    "eyeshadow_under_eye", "lipstick_mark_on_photo", "two-tone_lips",
  ]);
  assert.ok(
    samples.some((s) => s.tags.split(", ").some((t) => released.has(t))),
    "60 个 portrait 样本里应至少出现一次非 good 的表情/妆容标签",
  );
  for (const s of samples) {
    const tokens = s.tags.split(", ");
    assert.ok(tokens.includes("black_eyes") || tokens.includes("brown_eyes"), `瞳色应保持黑/棕：${s.tags}`);
  }
});
