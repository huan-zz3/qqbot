/**
 * news-compose.test.ts —— src/news/compose.js 的两条消息拼装。
 *
 * 覆盖摘要条骨架（标题/导语/分组目录）、空分组省略、全部为空、失败分组降级、
 * 详情节点的前缀/序号/meta/摘要优先级/hover 回退/链接独立成行，以及追踪同构输出。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

const { composeReport, composeTrack, reportHeader } = await import("../src/news/compose.js");
import type { DigestEntry, DigestSection } from "../src/news/compose.js";

const date = new Date("2026-12-05T12:00:00Z"); // 北京时间 12 月 5 日

function entry(overrides: Partial<DigestEntry> & { title: string; url: string }): DigestEntry {
  return { ...overrides };
}

function reportSections(): DigestSection[] {
  return [
    {
      title: "Steam 热榜",
      status: "ok",
      entries: [
        entry({
          title: "Grind Tweaks",
          meta: "28 订阅",
          summary: "UI 与成长节奏调整的小型模组。",
          url: "https://steamcommunity.com/sharedfiles/filedetails/?id=3846622942",
        }),
        entry({ title: "MM2 UI Crash Guard", meta: "12 订阅", url: "https://example.com/2" }),
      ],
    },
    {
      title: "Nexus 更新",
      status: "ok",
      entries: [
        entry({
          title: "Spells of the Old Realms",
          meta: "v5.5.5",
          summary: "修复了围城战中的镜头抖动。",
          url: "https://www.nexusmods.com/mountandblade2bannerlord/mods/355",
        }),
      ],
    },
  ];
}

test("reportHeader：北京时间日期", () => {
  assert.equal(reportHeader(date), "【骑砍2 Mod 日报】12月5日");
  assert.equal(reportHeader(new Date("2026-12-05T17:00:00Z")), "【骑砍2 Mod 日报】12月6日");
});

test("摘要条骨架：标题 + 导语 + 分组目录（只列序号与标题）", () => {
  const digest = composeReport(reportSections(), { date, intro: "今日骑砍2 Mod 速览：两个小型修复。" });
  assert.ok(digest.summary.startsWith("【骑砍2 Mod 日报】12月5日\n\n今日骑砍2 Mod 速览：两个小型修复。"));
  assert.ok(digest.summary.includes("▍Steam 热榜（2）\n1. Grind Tweaks\n2. MM2 UI Crash Guard"));
  assert.ok(digest.summary.includes("▍Nexus 更新（1）\n1. Spells of the Old Realms"));
  // 目录不写 meta / 链接。
  assert.ok(!digest.summary.includes("28 订阅"));
  assert.ok(!digest.summary.includes("https://"));
});

test("导语为空时省略导语段，不留空行", () => {
  const digest = composeReport(reportSections(), { date });
  assert.ok(digest.summary.startsWith("【骑砍2 Mod 日报】12月5日\n\n▍Steam 热榜（2）"));
});

test("空分组（none/empty）整段省略", () => {
  const sections = reportSections();
  sections[1] = { title: "Nexus 更新", status: "none", entries: [] };
  const digest = composeReport(sections, { date });
  assert.ok(digest.summary.includes("▍Steam 热榜（2）"));
  assert.ok(!digest.summary.includes("Nexus 更新"));
  assert.equal(digest.details.length, 2);

  sections[1] = { title: "Nexus 更新", status: "empty", entries: [] };
  assert.ok(!composeReport(sections, { date }).summary.includes("Nexus 更新"));
});

test("全部为空：标题 + 今日暂无新内容，details 为空", () => {
  const digest = composeReport(
    [
      { title: "Steam 热榜", status: "none", entries: [] },
      { title: "Nexus 更新", status: "empty", entries: [] },
    ],
    { date, intro: "导语不该出现" },
  );
  assert.equal(digest.summary, "【骑砍2 Mod 日报】12月5日\n\n今日暂无新内容");
  assert.deepEqual(digest.details, []);
});

test("失败分组：标题写「获取失败」且不列条目；详情也有一条", () => {
  const digest = composeReport(
    [
      { title: "Steam 热榜", status: "ok", entries: [entry({ title: "A", url: "https://a" })] },
      { title: "Nexus 更新", status: "failed", entries: [] },
    ],
    { date },
  );
  assert.ok(digest.summary.includes("▍Nexus 更新（获取失败）"));
  assert.ok(!digest.summary.includes("今日暂无新内容"));
  assert.deepEqual(digest.details, ["Steam 热榜 · 1. A\nhttps://a", "Nexus 更新\n获取失败"]);
});

test("只有失败组：不写「今日暂无新内容」", () => {
  const digest = composeReport([{ title: "Nexus 更新", status: "failed", entries: [] }], { date });
  assert.equal(digest.summary, "【骑砍2 Mod 日报】12月5日\n\n▍Nexus 更新（获取失败）");
  assert.deepEqual(digest.details, ["Nexus 更新\n获取失败"]);
});

test("详情节点：分组前缀 · 序号 · 标题（meta），摘要优先、链接独立成行", () => {
  const digest = composeReport(reportSections(), { date });
  assert.deepEqual(digest.details, [
    "Steam 热榜 · 1. Grind Tweaks（28 订阅）\nUI 与成长节奏调整的小型模组。\nhttps://steamcommunity.com/sharedfiles/filedetails/?id=3846622942",
    "Steam 热榜 · 2. MM2 UI Crash Guard（12 订阅）\nhttps://example.com/2",
    "Nexus 更新 · 1. Spells of the Old Realms（v5.5.5）\n修复了围城战中的镜头抖动。\nhttps://www.nexusmods.com/mountandblade2bannerlord/mods/355",
  ]);
});

test("标题译名：渲染为「原名（译名）」，缺失或同原名时不加括号", () => {
  const withZh = composeReport(
    [
      {
        title: "Steam 热榜",
        status: "ok",
        entries: [entry({ title: "Grind Tweaks", titleZh: "打磨调整", meta: "28 订阅", url: "https://a" })],
      },
    ],
    { date },
  );
  assert.ok(withZh.summary.includes("1. Grind Tweaks（打磨调整）"));
  assert.equal(withZh.details[0], "Steam 热榜 · 1. Grind Tweaks（打磨调整）（28 订阅）\nhttps://a");

  const emptyZh = composeReport(
    [
      {
        title: "Steam 热榜",
        status: "ok",
        entries: [entry({ title: "Grind Tweaks", titleZh: "", url: "https://b" })],
      },
    ],
    { date },
  );
  assert.ok(emptyZh.summary.includes("1. Grind Tweaks"));
  assert.ok(!emptyZh.summary.includes("Grind Tweaks（"));
  assert.equal(emptyZh.details[0], "Steam 热榜 · 1. Grind Tweaks\nhttps://b");

  const sameZh = composeReport(
    [
      {
        title: "Steam 热榜",
        status: "ok",
        entries: [entry({ title: "Grind Tweaks", titleZh: "Grind Tweaks", url: "https://c" })],
      },
    ],
    { date },
  );
  assert.equal(sameZh.details[0], "Steam 热榜 · 1. Grind Tweaks\nhttps://c");
});

test("详情摘要优先于 hover；缺摘要时回退 hover 截 40 字", () => {
  const digest = composeReport(
    [
      {
        title: "Steam 热榜",
        status: "ok",
        entries: [
          entry({ title: "有摘要", summary: "模型摘要", hover: "不该出现的 hover", url: "https://a" }),
          entry({ title: "无摘要", hover: "描".repeat(60), url: "https://b" }),
          entry({ title: "都空", url: "https://c" }),
        ],
      },
    ],
    { date },
  );
  assert.equal(digest.details[0], "Steam 热榜 · 1. 有摘要\n模型摘要\nhttps://a");
  assert.equal(digest.details[1], `Steam 热榜 · 2. 无摘要\n${"描".repeat(40)}\nhttps://b`);
  assert.equal(digest.details[2], "Steam 热榜 · 3. 都空\nhttps://c");
});

test("composeTrack：无导语，结构同日报", () => {
  const digest = composeTrack([
    {
      title: "Mod 更新",
      status: "ok",
      entries: [
        entry({
          title: "RTS Camera",
          meta: "Steam 2026-12-03 · Nexus v5.5.6",
          summary: "版本号提升，主要改动为修复相机切换崩溃。",
          url: "https://example.com/355",
        }),
      ],
    },
  ]);
  assert.equal(
    digest.summary,
    "【Mod 更新提醒】\n\n▍Mod 更新（1）\n1. RTS Camera",
  );
  assert.deepEqual(digest.details, [
    "Mod 更新 · 1. RTS Camera（Steam 2026-12-03 · Nexus v5.5.6）\n版本号提升，主要改动为修复相机切换崩溃。\nhttps://example.com/355",
  ]);
});

test("composeTrack：全部为空时同样只有标题 + 今日暂无新内容", () => {
  const digest = composeTrack([{ title: "Mod 更新", status: "none", entries: [] }]);
  assert.equal(digest.summary, "【Mod 更新提醒】\n\n今日暂无新内容");
  assert.deepEqual(digest.details, []);
});
